# Antigravity CLI addressed delivery and reconnect

On December 4, 2026, Dispatch Next exercised its CLI delivery route against installed Antigravity CLI 1.5.22 and Bun 1.4.5. The test used one synthetic addressed message, a new profile, a private database, and a dedicated local Rex session labelled `radio-test`. The Antigravity desktop app was not launched. The CLI also performed a separate earlier diagnostic run in another disposable profile, which identified the tool permission request.

| Evidence | Observed value |
| --- | --- |
| Rex instance | `636f00a3-e3bc-4220-a677-20cb16d945af` |
| Rex session | `session:01a24255-b0ae-7138-8051-86451481891d` |
| Antigravity CLI profile | `dis132-final-dx16rk` |
| Dispatch actor | `rs_0yz32280pz31m3t3znt79zse3z` |
| ACP session | `1e8f68ae-2dc1-4add-b285-4da992f7f4f3` |
| Message | `40ba4ee0-f06a-4e4a-ab77-dffd59486035` |
| Delivery attempt | `e3710946-d12e-40e5-8313-8545ecfd7424` |
| ACK | One `native_tool` fact, from the actor above, generation 1 |

The provider log recorded one `session/new`, two `session/load` calls (delivery and reconnect), and one `session/prompt`. The original attempt reported `accepted_pending`. The MCP tool wrote its explicit ACK to the Dispatch inbox before the turn returned. A fresh Dispatch CLI process returned the original actor and native IDs with `created: false`. Repeating the delivery key returned the identical attempt, and a different key was rejected because the message had recipient consumption evidence. The reopened database had one attempt and one ACK.

A real actor MCP request with generation 2 was denied. The tool list exposed only the ACK tool for that delivery, and the fact count remained one. A separate fixture exercised a lost response after submission, which durably held the attempt and made no additional ACP calls. A disposable database made with the previous branch retained its binding, addressed message, receipt, and ACK after schema migration, and SQLite reported no foreign-key violations.

Both test profiles were archived privately and the exact disposable Rex session was removed after the proof processes exited.

## Post-review rerun

After moving the durable submission marker to immediately before the ACP prompt, a fresh `agy` 1.5.22 run recorded one explicit ACK for message `77716c69-302a-4875-85dd-ba4e71c16721` on attempt `ea9645e5-9131-4901-b864-5f4ecf11ebd2`. A fresh process loaded the same session `609b5196-5868-4de2-86d9-7c5195061b6e`. The logs again showed one `session/new`, two `session/load` calls, and one `session/prompt`. The same key returned the original attempt, a new key was denied after the ACK, and the disposable Rex session was removed. A focused regression separately verified that a failed load leaves the original attempt reserved for retry and a lost prompt response still holds it as unknown.
