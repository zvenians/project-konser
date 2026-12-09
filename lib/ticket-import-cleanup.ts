import type { Sql } from "postgres";

// Only pass fresh random keys uploaded by this import, never reused originals.
export async function cleanupUnreferencedTicketImports(
  database: () => Sql,
  classId: string,
  uploaded: string[],
  remove: (key: string) => Promise<unknown>,
) {
  if (!uploaded.length) return;
  try {
    const unused = await database().begin(
      "isolation level read committed",
      async (tx) => {
        // Both import writers lock this category before inserting inventory.
        // Wait for their outcome before reading references in a fresh snapshot.
        const [category] = await tx`SELECT id FROM ticket_classes WHERE id=${classId} FOR UPDATE`;
        if (!category) return [];
        const unused: string[] = [];
        for (const key of uploaded) {
          const [reference] = await tx`SELECT id FROM ticket_inventory WHERE file_key=${key}
            UNION ALL SELECT id FROM ticket_pdf_revisions
            WHERE previous_file_key=${key} OR replacement_file_key=${key} LIMIT 1`;
          if (!reference) unused.push(key);
        }
        return unused;
      },
    );
    await Promise.allSettled(unused.map((key) => remove(key)));
  } catch {
    // Unproven outcomes retain the PDFs and preserve the import's error response.
  }
}
