import type { Sql } from "postgres";

export async function cleanupUnreferencedPaymentProof(
  database: () => Sql,
  source: "ORDER" | "DONATION",
  sourceId: string,
  key: string,
  remove: () => Promise<unknown>,
) {
  try {
    const unreferenced = await database().begin(
      "isolation level read committed",
      async (tx) => {
        // Wait for the original writer to commit or roll back before checking
        // references. An unlocked absence check can race an in-flight COMMIT.
        const [owner] =
          source === "ORDER"
            ? await tx`SELECT id FROM orders WHERE id=${sourceId} FOR UPDATE`
            : await tx`SELECT id FROM donations WHERE id=${sourceId} FOR UPDATE`;
        if (!owner) return false;
        const [submission] =
          await tx`SELECT id FROM payment_submissions WHERE receipt_file_key=${key} LIMIT 1`;
        return !submission;
      },
    );
    if (unreferenced) await remove();
  } catch {
    // An unavailable reconciliation must retain the proof and the caller's error.
  }
}
