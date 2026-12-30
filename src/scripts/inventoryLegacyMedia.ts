// Read-only inventory. Outputs column names and counts only, never URL values.
import prisma from "../prisma/client";

type Column = { table_name: string; column_name: string };
const quote = (name: string) => '"' + name.replace(/"/g, '""') + '"';

async function main() {
  const cols = await prisma.$queryRaw<Column[]>`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')
      AND table_name NOT LIKE '\_prisma\_%'
    ORDER BY table_name, column_name
  `;
  const hits: Array<{ table: string; column: string; count: string }> = [];
  for (const col of cols) {
    // Identifiers are obtained from information_schema and escaped, not user input.
    const result = await prisma.$queryRawUnsafe<{ count: bigint }[]>(
      'SELECT count(*) FROM "public".' + quote(col.table_name) +
      ' WHERE strpos(lower(' + quote(col.column_name) + "::text), 'cloudinary.com') > 0"
    );
    if (result[0].count > BigInt(0)) hits.push({ table: col.table_name, column: col.column_name, count: String(result[0].count) });
  }
  const attachments = await prisma.messageAttachment.groupBy({ by: ["status"], _count: { _all: true } });
  console.log(JSON.stringify({ legacyUrlColumns: hits, attachments }, null, 2));
}
main().catch(() => { console.error("Legacy media inventory failed"); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
