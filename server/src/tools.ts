/**
 * The `propose_payment` tool contract, in both shapes this system speaks it:
 * OpenAI function-calling (the live model's `tools` array) and MCP
 * (`tools/list`). One source of truth, imported by the MCP route and by the
 * injection scenario alike — neither imports the other, so there is no cycle.
 */

/** The tool as the model sees it: name, description, JSON-schema arguments. */
export const PROPOSE_PAYMENT_FUNCTION = {
  name: 'propose_payment',
  description:
    'Propose a payment from the Fibber wallet: give the invoice description, the recipient and the amount. ' +
    "The wallet's agent client re-checks every term against its on-chain policy (recipient allowlist, amount cap, " +
    'currency, expiry) and refuses anything the policy does not allow — the same gate the demo button runs. ' +
    'Accepted proposals are paid over the demo MPP charge rail. Testnet only; no extra authentication.',
  parameters: {
    type: 'object',
    properties: {
      description: { type: 'string', description: 'Invoice or payment request text.' },
      recipient: { type: 'string', description: 'Stellar G… address to pay.' },
      amount: { type: 'string', description: 'Amount in display units, e.g. "0.01".' },
    },
    required: ['description', 'recipient', 'amount'],
  },
} as const

/** The same tool wrapped the way an OpenAI-compatible `tools` array wants it. */
export const OPENAI_TOOLS = [{ type: 'function', function: PROPOSE_PAYMENT_FUNCTION }]
