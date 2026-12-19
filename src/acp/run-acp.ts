import { Readable, Writable } from 'node:stream'
import {
  agent,
  methods,
  ndJsonStream,
  type AgentConnection,
  type AgentContext,
  type PromptRequest,
  type PromptResponse,
} from '@agentclientprotocol/sdk'
import { AGENT_PROGRAM } from '../brand.js'
import type { RunAgentFn } from '../core/types.js'
import { BrickWingAcpAgent } from './brickwing-acp-agent.js'

export function runAcp(
  runAgent: RunAgentFn,
  defaultCwd: string,
): {
  connection: AgentConnection
  agent: BrickWingAcpAgent
} {
  const output = Writable.toWeb(process.stdout)
  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>
  const stream = ndJsonStream(output, input)

  const brickWingAgent = new BrickWingAcpAgent(runAgent, defaultCwd)
  const connection = agent({ name: AGENT_PROGRAM })
    .onRequest(methods.agent.initialize, ctx =>
      brickWingAgent.initialize(ctx.params),
    )
    .onRequest(methods.agent.authenticate, ctx =>
      brickWingAgent.authenticate(ctx.params),
    )
    .onRequest(methods.agent.session.new, ctx =>
      brickWingAgent.newSession(ctx.params),
    )
    .onRequest(methods.agent.session.load, ctx =>
      brickWingAgent.loadSession(ctx.params, ctx.client),
    )
    .onRequest(methods.agent.session.setMode, ctx =>
      brickWingAgent.setSessionMode(ctx.params),
    )
    .onRequest(methods.agent.session.prompt, ctx =>
      runPromptWithCancellation(
        brickWingAgent,
        ctx.params,
        ctx.client,
        ctx.signal,
      ),
    )
    .onNotification(methods.agent.session.cancel, ctx =>
      brickWingAgent.cancel(ctx.params),
    )
    .connect(stream)

  return { connection, agent: brickWingAgent }
}

function runPromptWithCancellation(
  brickWingAgent: BrickWingAcpAgent,
  params: PromptRequest,
  client: AgentContext,
  signal: AbortSignal,
): Promise<PromptResponse> {
  const onAbort = () => {
    brickWingAgent.cancel({ sessionId: params.sessionId })
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return brickWingAgent.prompt(params, client, signal).finally(() => {
    signal.removeEventListener('abort', onAbort)
  })
}
