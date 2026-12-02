"""
Minimal Synap documents example: Python, no framework.

Run after:
    pip install "maximem-synap>=0.9.1"
    export SYNAP_API_KEY=synap_...         # never paste a key into a chat or commit it
    python documents-minimal.py path/to/file.pdf

Uploads one file as a document, waits until it is processed, then reads it back
with a fetch and prints each passage with its citation. Documents are enabled on
every instance; an upload costs credits (an unchanged re-upload is free).
"""

import asyncio
import sys

from maximem_synap import (
    FilePart,
    InsufficientCreditsForDocumentError,
    MaximemSynapSDK,
    UnsupportedFormatError,
)


async def main(path: str) -> None:
    sdk = MaximemSynapSDK()  # reads SYNAP_API_KEY from the environment
    await sdk.initialize()
    try:
        # B2C shape: user_id alone. On B2B (whoami reports user_context_isolation="strict")
        # pass customer_id="acme" as well, or customer_id alone to share the document with
        # everyone under that customer. On B2C a customer_id is rejected with HTTP 400.
        # Use a test id (test_user_<purpose>_<8 random chars>) if you want it cleaned up later.
        user_id = "test_user_docs_a1b2c3d4"

        try:
            result = await sdk.memories.create(
                document=FilePart(path=path),
                document_id="demo-document",   # one stable id per document: a changed re-upload is a new version
                document_type="knowledge-article",
                user_id=user_id,
            )
        except InsufficientCreditsForDocumentError as e:
            print(f"Not enough credits: needs {e.estimate_credits}, balance {e.balance_credits}. Tell the human.")
            return
        except UnsupportedFormatError as e:
            print(f"Format not accepted (pdf, docx, xlsx, pptx, txt, md, csv, html, json, images, jsonl): {e}")
            return

        print(f"document_key={result.document_key} version={result.version} stage={result.processing_stage}")

        # No sleep loops: wait_for_completion polls status for you (2 s, up to 300 s; raises TimeoutError).
        final = await sdk.memories.wait_for_completion(result.ingestion_id)
        print(f"status={final.status}")
        if final.status == "failed":
            print(final.error_message)
            return

        # A fetch needs a search_query when you pass document filters.
        ctx = await sdk.fetch(
            user_id=user_id,
            search_query=["what is this document about?"],
            kinds=["passage"],             # passages of documents only; omit to get memories too
        )
        for passage in ctx.passages or []:
            cite = passage.get("citation") or {}
            print(passage.get("content", "")[:120])
            # Show this to the user: the source, version, section and page.
            print("  source:", cite.get("document_key"), "v", cite.get("version"),
                  cite.get("section_path"), "page", cite.get("page"))
    finally:
        await sdk.shutdown()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
