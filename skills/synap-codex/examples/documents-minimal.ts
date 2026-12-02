/**
 * Minimal Synap documents example: TypeScript, no framework.
 *
 * Run after:
 *   npm install @maximem/synap-js-sdk@">=0.9.0"      // 0.9.0 may take a few days to appear on npm
 *   export SYNAP_API_KEY=synap_...                    // never paste a key into a chat or commit it
 *   npx tsx documents-minimal.ts path/to/file.pdf
 *
 * Uploads one file as a document, waits until it is processed, then reads it back
 * with a fetch and prints each passage with its citation. Documents are enabled on
 * every instance; an upload costs credits (an unchanged re-upload is free).
 */

import { SynapClient, filePart } from "@maximem/synap-js-sdk";

async function main(path: string) {
  const sdk = new SynapClient(); // reads SYNAP_API_KEY from the environment
  await sdk.initialize();

  try {
    // B2C shape: user_id alone. On B2B add customer_id (or pass customer_id alone to share
    // the document with everyone under that customer). On B2C a customer_id is rejected.
    const user_id = "test_user_docs_a1b2c3d4";

    let result;
    try {
      result = await sdk.memories.create({
        document: filePart({ path }),
        document_id: "demo-document", // one stable id per document: a changed re-upload is a new version
        document_type: "knowledge-article",
        user_id,
      });
    } catch (e) {
      // 402 (not enough credits for the estimate), 415 (format), 413 (too large): tell the human.
      console.error("Upload refused:", (e as Error).name, (e as Error).message);
      return;
    }
    console.log(result.document_key, result.version, result.processing_stage);

    // No sleep loops. JavaScript returns the last status it saw when the time runs out.
    const final = await sdk.memories.wait_for_completion(result.ingestion_id);
    console.log("status:", final["status"]);
    if (final["status"] === "failed") {
      console.error(final["error_message"]);
      return;
    }

    // Document filters need a search_query.
    const ctx = await sdk.fetch({
      user_id,
      search_query: ["what is this document about?"],
      kinds: ["passage"], // passages of documents only; omit to get memories too
    });
    // No named types for document items yet: read them off as plain objects.
    const passages = ((ctx as unknown as Record<string, unknown>)["passages"] ?? []) as Array<Record<string, unknown>>;
    for (const p of passages) {
      const cite = (p["citation"] ?? {}) as Record<string, unknown>;
      console.log(String(p["content"] ?? "").slice(0, 120));
      // Show this to the user: the source, version, section and page.
      console.log("  source:", cite["document_key"], "v", cite["version"], cite["section_path"], "page", cite["page"]);
    }
  } finally {
    await sdk.shutdown();
  }
}

main(process.argv[2]).catch((e) => {
  console.error(e);
  process.exit(1);
});
