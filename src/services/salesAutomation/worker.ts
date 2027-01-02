import { Prisma } from "@prisma/client";
import axios from "axios";
import crypto from "node:crypto";
import prisma from "../../prisma/client";
import { ENV } from "../../config/env";
import { hasPlanChannel, type PlanChannel } from "../../config/planEntitlements";
import { getPlanAccess } from "../billing.service";
import { resolveConversationAccess } from "../conversationAccess.service";
import { acquireTelegramSellerLock } from "../telegramConnectionLock.service";
import { resolveActiveOwner } from "../whatsappOwnership.service";
import { authorizeInstagramReply } from "../instagramMessaging.service";
import { authorizeFacebookReply } from "../facebookMessaging.service";
import { sendInstagramText, sendInstagramMedia } from "../instagramApi.service";
import { sendFacebookText, sendFacebookMedia } from "../facebookApi.service";
import { decrypt } from "../crypto.service";
import { sendChatMedia } from "../messaging/chatMedia.service";
import { storePrivateChatMedia } from "../chatMediaStorage.service";
import { prepareInstagramMediaDelivery } from "../instagramMediaDelivery.service";
import { readR2CataloguePhoto } from "../r2MediaStorage.service";
import { emitAuthorizedConversationEvents } from "../conversationRealtime.service";
import { normalizeFeatureFlags, FEATURE_FLAGS_KEY } from "../featureFlags.service";
import { logger } from "../../utils/logger";
import { pilotIds, isSalesPilot, salesPilotEnabled } from "./config";
import { canRespond, approvedImageUrl, MAX_INBOUND_AGE_MS, DAILY_ATTEMPTS, renderReply, type ProductFact, type SalesDecision } from "./policy";
import { decideSalesAction } from "./decision";

type Candidate={conversationId:number;sellerId:number;platform:string;messageId:number};
const productSelect={id:true,name:true,description:true,category:true,price:true,stock:true,sizes:true,imageUrl:true} as const;
const TX={maxWait:5000,timeout:40000};
async function latest(tx:Prisma.TransactionClient,conversationId:number) {
  return tx.message.findFirst({where:{conversationId,isInternal:false},orderBy:[{createdAt:"desc"},{id:"desc"}]});
}
async function authorize(tx:Prisma.TransactionClient,c:Candidate) {
  if (!salesPilotEnabled()) return null;
  await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
  if (c.platform==="TELEGRAM") await acquireTelegramSellerLock(tx,c.sellerId);
  const access=await resolveConversationAccess(tx,c.conversationId,c.sellerId);
  if (!access || access.accessType!=="OWNER" || access.conversation.platform!==c.platform ||
      access.conversation.status!=="OPEN" || !access.conversation.externalThreadId) return null;
  await tx.$queryRaw`SELECT "id" FROM "Seller" WHERE "id" = ${c.sellerId} FOR UPDATE`;
  if (!(await isSalesPilot(c.sellerId,tx))) return null;
  const seller=await tx.seller.findUnique({where:{id:c.sellerId},include:{freeAccessGrants:{where:{revokedAt:null},orderBy:{createdAt:"desc"},take:1}}});
  if (!seller || seller.status!=="ACTIVE") return null;
  const plan=getPlanAccess(seller);
  if (!plan.hasAccess || !plan.plan || !hasPlanChannel(plan.plan,c.platform.toLowerCase() as PlanChannel)) return null;
  const flags=await tx.adminSetting.findUnique({where:{key:FEATURE_FLAGS_KEY}});
  if (normalizeFeatureFlags(flags?.value).maintenanceMode) return null;
  const inbound=await latest(tx,c.conversationId);
  if (!inbound || inbound.id!==c.messageId || inbound.sender!=="CUSTOMER" || inbound.direction!=="INBOUND" ||
      !inbound.externalMessageId || inbound.type!=="text") return null;
  return {seller,conversation:access.conversation,inbound};
}
function eligible(a:NonNullable<Awaited<ReturnType<typeof authorize>>>,attempted:boolean,now:Date) {
  return canRespond({mode:a.seller.salesAutomationMode,override:a.conversation.salesAutomationOverride,
    delayMinutes:a.seller.salesAutomationDelayMinutes,enabledAt:a.seller.salesAutomationEnabledAt,
    inboundAt:a.inbound.createdAt,now,attempted,open:a.conversation.status==="OPEN"});
}
async function claim(c:Candidate) {
  return prisma.$transaction(async tx=>{
    const a=await authorize(tx,c), now=new Date();
    if (!a || !eligible(a,!!a.inbound.salesAutomationAttemptedAt,now)) return null;
    const since=new Date(now); since.setUTCHours(0,0,0,0);
    // Seller row lock serializes the per-seller daily cap across worker replicas.
    if(await tx.message.count({where:{conversation:{sellerId:c.sellerId},salesAutomationAttemptedAt:{gte:since}}})>=DAILY_ATTEMPTS) return null;
    const marked=await tx.message.updateMany({where:{id:c.messageId,salesAutomationAttemptedAt:null},data:{salesAutomationAttemptedAt:now}});
    if(marked.count!==1)return null;
    return {at:now,enabledAt:a.seller.salesAutomationEnabledAt!.getTime()};
  },TX);
}
async function getCandidates(ids:number[]) {
  // Index-supported recent conversations, one latest external message per conversation.
  // Never select old history, resolved conversations, or a message already attempted.
  const cutoff = new Date(Date.now()-MAX_INBOUND_AGE_MS),now=new Date();
  const since=new Date(now);since.setUTCHours(0,0,0,0);
  return prisma.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT c.id AS "conversationId",c."sellerId",c.platform::text AS platform,m.id AS "messageId"
    FROM "Conversation" c JOIN "Seller" s ON s.id=c."sellerId"
    JOIN LATERAL (
      SELECT id,sender,direction,type,"externalMessageId","createdAt","salesAutomationAttemptedAt"
      FROM "Message" WHERE "conversationId"=c.id AND "isInternal"=false
      ORDER BY "createdAt" DESC,id DESC LIMIT 1
    ) m ON true
    WHERE c."sellerId" IN (${Prisma.join(ids)}) AND c.status='OPEN' AND c."lastMessageAt">=${cutoff}
      AND (SELECT count(*) FROM "Message" attempted JOIN "Conversation" old ON old.id=attempted."conversationId" WHERE old."sellerId"=s.id AND attempted."salesAutomationAttemptedAt">=${since}) < ${DAILY_ATTEMPTS}
      AND s.status='ACTIVE' AND s."salesAutomationMode" IN ('AI','HYBRID')
      AND c."salesAutomationOverride" IN ('DEFAULT','AI')
      AND m.sender='CUSTOMER' AND m.direction='INBOUND' AND m.type='text' AND m."externalMessageId" IS NOT NULL
      AND m."salesAutomationAttemptedAt" IS NULL AND m."createdAt">=${cutoff}
      AND m."createdAt">=s."salesAutomationEnabledAt" AND m."createdAt"<=${now}
      AND (s."salesAutomationMode"='AI' OR c."salesAutomationOverride"='AI'
           OR m."createdAt" <= ${now} - s."salesAutomationDelayMinutes" * interval '1 minute')
    ORDER BY m."createdAt" ASC LIMIT 8`);
}
type PreparedPhoto={productId:number;imageUrl:string;storageKey:string;bytes:Buffer;mimeType:string;name:string;capability:string|null};
async function preparePhoto(c:Candidate,decision:SalesDecision,products:ProductFact[]):Promise<PreparedPhoto|null>{
  if(decision.intent!=="PRODUCTS")return null;
  const product=products.find(p=>decision.productIds[0]===p.id);
  const imageUrl=approvedImageUrl(product?.imageUrl??null,ENV.R2_PUBLIC_BASE_URL);
  if(!product || !imageUrl || !/\.(jpg|png)$/.test(imageUrl))return null;
  try {
    const key=new URL(imageUrl).pathname.slice(1);
    const {bytes,mimeType}=await readR2CataloguePhoto(key);
    const ext=mimeType==="image/jpeg"?"jpg":"png";
    const storageKey="hypnate-private-chat/"+crypto.randomBytes(32).toString("hex")+"."+ext;
    await storePrivateChatMedia(storageKey,bytes);
    const capability=["INSTAGRAM","FACEBOOK"].includes(c.platform)?await prepareInstagramMediaDelivery(storageKey,bytes):null;
    return {productId:product.id,imageUrl,storageKey,bytes,mimeType,name:"product-"+product.id+"."+ext,capability};
  }catch{return null;} // Text with a verified public photo link is the fallback.
}
async function sendText(platform:string,thread:string,recipient:string,token:string,text:string):Promise<string>{
  const config={timeout:10000,maxRedirects:0,maxContentLength:65536};
  if(platform==="INSTAGRAM")return sendInstagramText(thread,recipient,token,text);
  if(platform==="FACEBOOK")return sendFacebookText(thread,recipient,token,text);
  if(platform==="TELEGRAM"){
    if(!/^\d+:[A-Za-z0-9_-]+$/.test(token)||!/^-?\d{1,20}$/.test(recipient))throw new Error("Invalid channel");
    const response=await axios.post("https://api.telegram.org/bot"+token+"/sendMessage",{chat_id:recipient,text},config);
    const id=response.data?.result?.message_id;
    if(response.data?.ok!==true||!Number.isSafeInteger(id)||id<=0)throw new Error("Unconfirmed send");
    return String(id);
  }
  if(platform==="WHATSAPP"){
    if(!/^\d{1,80}$/.test(thread)||!/^\d{1,30}$/.test(recipient)||!/^v\d+\.\d+$/.test(ENV.META_GRAPH_VERSION))throw new Error("Invalid channel");
    const response=await axios.post("https://graph.facebook.com/"+ENV.META_GRAPH_VERSION+"/"+thread+"/messages",
      {messaging_product:"whatsapp",to:recipient,type:"text",text:{body:text}},{...config,headers:{Authorization:"Bearer "+token}});
    const id=response.data?.messages?.[0]?.id;
    if(typeof id!=="string"||!id.trim()||id.length>512)throw new Error("Unconfirmed send");
    return id;
  }
  throw new Error("Unsupported channel");
}
async function deliver(c:Candidate,claim:{at:Date;enabledAt:number},decision:SalesDecision,photo:PreparedPhoto|null) {
  return prisma.$transaction(async tx=>{
    const a=await authorize(tx,c);
    if(!a||a.inbound.salesAutomationAttemptedAt?.getTime()!==claim.at.getTime()||
      a.seller.salesAutomationEnabledAt?.getTime()!==claim.enabledAt||!eligible(a,false,new Date()))return [];
    const conversation=a.conversation,thread=conversation.externalThreadId!,recipient=conversation.externalUserId;
    let connectionId:number;
    if(c.platform==="WHATSAPP"){
      const owner=await resolveActiveOwner(tx,thread);
      if(owner.sellerId!==c.sellerId)return [];
      connectionId=owner.connectionId;
    }else if(c.platform==="INSTAGRAM"){
      const {owner}=await authorizeInstagramReply(tx,c.sellerId,c.conversationId);connectionId=owner.connection.id;
    }else if(c.platform==="FACEBOOK"){
      const {owner}=await authorizeFacebookReply(tx,c.sellerId,c.conversationId);connectionId=owner.connection.id;
    }else if(c.platform==="TELEGRAM"){
      connectionId=Number(thread);if(!Number.isSafeInteger(connectionId)||connectionId<=0)return [];
    }else return [];
    const connection=await tx.channelConnection.findFirst({where:{id:connectionId,sellerId:c.sellerId,platform:conversation.platform,isActive:true},select:{accessToken:true}});
    if(!connection?.accessToken)return [];
    const token=decrypt(connection.accessToken);
    // Read actual catalogue facts again immediately before sending. Never apply model-written prices.
    const facts=await tx.product.findMany({where:{sellerId:c.sellerId,id:{in:decision.productIds},stock:{gt:0}},select:productSelect});
    let reply=renderReply(decision,facts,ENV.R2_PUBLIC_BASE_URL);
    if(reply.length>1000)reply=renderReply({...decision,productIds:decision.productIds.slice(0,1)},facts,ENV.R2_PUBLIC_BASE_URL);
    const validPhoto=photo && facts.some(p=>p.id===photo.productId&&p.imageUrl===photo.imageUrl)?photo:null;
    const meta={salesAutomation:true,sourceInboundId:c.messageId};
    const messages=[];
    const saveText=async(externalMessageId:string)=>tx.message.create({data:{conversationId:c.conversationId,sender:"SELLER",direction:"OUTBOUND",status:"SENT",text:reply,type:"text",externalMessageId,metadata:meta,isRead:true}});
    const savePhoto=async(externalMessageId:string,p:PreparedPhoto,caption:string)=>tx.message.create({data:{
      conversationId:c.conversationId,sender:"SELLER",direction:"OUTBOUND",status:"SENT",text:caption||"[Image message]",type:"image",externalMessageId,isRead:true,
      metadata:{...meta,chatAttachment:{kind:"image",fileName:p.name}},attachment:{create:{platform:conversation.platform,sourceSellerId:c.sellerId,sourceConnectionId:connectionId,sourceThreadId:thread,providerFileId:externalMessageId,kind:"image",fileName:p.name,status:"READY",storageKey:p.storageKey,mimeType:p.mimeType,declaredSize:p.bytes.length,byteSize:p.bytes.length}}
    }});
    if(validPhoto&&["WHATSAPP","TELEGRAM"].includes(c.platform)&&reply.length<=1024){
      const mid=await sendChatMedia(c.platform,token,thread,recipient,{kind:"image",mimeType:validPhoto.mimeType,fileName:validPhoto.name,bytes:validPhoto.bytes,caption:reply});
      messages.push(await savePhoto(mid,validPhoto,reply));
    }else{
      const mid=await sendText(c.platform,thread,recipient,token,reply);
      messages.push(await saveText(mid));
      if(validPhoto?.capability&&["INSTAGRAM","FACEBOOK"].includes(c.platform)){
        // Media failure must not discard a confirmed text message or trigger an automatic retry.
        let imageId:string|null=null;
        try{
          imageId=c.platform==="INSTAGRAM"?await sendInstagramMedia(thread,recipient,token,"image",validPhoto.capability):
            await sendFacebookMedia(thread,recipient,token,"image",validPhoto.capability);
        }catch{logger.warn("AI catalogue photo delivery not confirmed");}
        if(imageId)messages.push(await savePhoto(imageId,validPhoto,""));
      }
    }
    const last=messages[messages.length-1];
    await tx.conversation.update({where:{id:c.conversationId},data:{lastMessage:last.text,lastMessageAt:last.createdAt,
      ...(decision.intent==="HANDOVER"?{salesAutomationOverride:"MANUAL"}:{})}});
    return messages;
  },TX);
}
async function pauseFailed(c:Candidate,at:Date){
  // An ambiguous provider send is never retried automatically. A human must review it.
  try{await prisma.$transaction(async tx=>{
    const a=await authorize(tx,c);
    if(a?.inbound.salesAutomationAttemptedAt?.getTime()===at.getTime())
      await tx.conversation.update({where:{id:c.conversationId},data:{salesAutomationOverride:"MANUAL"}});
  },TX);}catch{/* no further side effects */}
}
async function processCandidate(c:Candidate,io:unknown){
  const claimed=await claim(c);
  if(!claimed)return;
  try{
    const history=(await prisma.message.findMany({where:{conversationId:c.conversationId,isInternal:false,conversation:{sellerId:c.sellerId}},orderBy:[{createdAt:"desc"},{id:"desc"}],take:10,select:{sender:true,text:true}})).reverse();
    const words=[...new Set(history.filter(m=>m.sender==="CUSTOMER").flatMap(m=>m.text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)??[]))].slice(-12);
    const matches=words.length?await prisma.product.findMany({where:{sellerId:c.sellerId,stock:{gt:0},OR:words.flatMap(word=>[{name:{contains:word,mode:"insensitive" as const}},{category:{contains:word,mode:"insensitive" as const}}])},take:30,orderBy:{id:"desc"},select:productSelect}):[];
    const products=matches.length?matches:await prisma.product.findMany({where:{sellerId:c.sellerId,stock:{gt:0}},take:30,orderBy:{id:"desc"},select:productSelect});
    const decision=await decideSalesAction(history,products);
    const photo=await preparePhoto(c,decision,products);
    const sent=await deliver(c,claimed,decision,photo);
    if(sent.length)try{await emitAuthorizedConversationEvents(io,c.conversationId,[
      ...sent.map(message=>({event:"new_message" as const,payload:message})),
      {event:"conversation_updated",payload:{conversationId:c.conversationId,conversation:null},toSellerRoom:true,refreshConversationInPayload:true}
    ]);}catch{logger.warn("AI reply realtime notification not confirmed");}
  }catch{
    logger.warn("AI sales attempt failed; human review required");
    await pauseFailed(c,claimed.at);
  }
}
export function startSalesAutomationWorker(io:unknown){
  if(!salesPilotEnabled())return;
  let running=false;
  const tick=async()=>{
    if(running)return;running=true;
    try{const ids=await pilotIds();if(ids.length)for(const c of await getCandidates(ids)){
      try{await processCandidate(c,io);}catch{logger.warn("AI candidate processing failed");}
    }}catch{logger.warn("AI sales worker scan failed");}finally{running=false;}
  };
  const timer=setInterval(()=>void tick(),10000);timer.unref();void tick();
}
