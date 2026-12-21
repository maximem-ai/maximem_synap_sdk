# Submitting the n8n workflow templates

Owner: Anish. Rules checked on 15 Dec 2026 against n8n's [Create templates](https://docs.n8n.io/contribute/create-templates/), [submission guidelines](https://docs.n8n.io/contribute/create-templates/submission-guidelines/) and [sticky note guidelines](https://docs.n8n.io/contribute/create-templates/sticky-note-guidelines/).

| Template | File | When |
|---|---|---|
| 1. Chat agent with Synap memory (MCP) | `chat-agent-with-synap-memory-mcp.json` | Now: the MCP server is live and it needs no community node |
| 2. New Synap memory → HubSpot note | `new-synap-memory-to-crm-note.json` | After the node is verified (it uses the Synap Trigger) |

## Before submitting

1. Import the file into n8n (**Workflows → Import from File**). Template 1 runs on n8n Cloud or self-hosted; template 2 needs the community node installed.
2. Create the credentials it asks for and run it once end to end:
   - Template 1: open the chat, tell the agent a fact, open a new chat and ask about it.
   - Template 2: activate it, add a memory for a HubSpot contact id (Synap Add Memory with User ID = the contact id), wait a few minutes, check the note on the contact.
3. Remove the credentials again before exporting. The files here carry only empty placeholder credentials and no keys; keep it that way. n8n rejects templates with keys, tokens, credential names/ids, personal emails or webhook URLs in parameters or notes.
4. Check the sticky notes still read correctly (yellow overview top left with **How it works** and **Setup**).
5. For template 2, name the community package and the version you tested in the description, as n8n asks for templates that use community nodes.

## Submit

1. Sign in at [creators.n8n.io](https://creators.n8n.io) with the Maximem creator account (the same one used for the node).
2. Submit **template 1** with:
   - **Title:** Chat agent with long-term memory per user (Maximem Synap MCP)
   - **Description:** what the overview sticky says, plus "Needs a Maximem Synap API key and an OpenAI key."
   - **Categories:** AI, AI Chatbot.
3. New creators can have **one template in review at a time**. Wait for n8n's email: approval publishes it; otherwise the email lists changes.
4. After the node is verified, submit **template 2** the same way (title: "Add new Maximem Synap memories to HubSpot contacts as notes"; categories: AI, CRM / Sales).

After three approved templates the account becomes a verified creator and can submit up to four at once.
