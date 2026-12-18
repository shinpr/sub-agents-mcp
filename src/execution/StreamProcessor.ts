import type { AgentType } from './AgentExecutor.js'

/** Returns the first candidate that is a non-empty string, or undefined when there is none. */
function firstNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') {
      return candidate
    }
  }
  return undefined
}

export class StreamProcessor {
  private resultJson: unknown = null
  private geminiResponseParts: string[] = []
  private codexAgentMessages: string[] = []
  private openCodeResponseParts: string[] = []
  private piLastAssistantMessage: Record<string, unknown> | null = null

  constructor(private readonly agentType: AgentType) {}

  processLine(line: string): boolean {
    const trimmedLine = line.trim()
    if (!trimmedLine || this.resultJson !== null) {
      return false
    }

    let json: unknown
    try {
      json = JSON.parse(trimmedLine)
    } catch {
      return false
    }

    if (!this.isRecord(json)) {
      return false
    }

    const agentType = this.agentType
    switch (agentType) {
      case 'cursor':
      case 'claude':
      case 'glm':
      case 'kimi':
        return this.processClaudeCompatibleLine(json)
      case 'gemini':
        return this.processGeminiLine(json)
      case 'codex':
        return this.processCodexLine(json)
      case 'grok':
        return this.processGrokLine(json)
      case 'antigravity':
        return this.processAntigravityLine(json)
      case 'opencode':
        return this.processOpenCodeLine(json)
      case 'command-code':
        return this.processCommandCodeLine(json)
      case 'mcode':
        return this.processMCodeLine(json)
      case 'pi':
        return this.processPiLine(json)
      default: {
        const unsupportedAgentType: never = agentType
        throw new Error(`Unsupported agent type: ${String(unsupportedAgentType)}`)
      }
    }
  }

  processCompleteOutput(output: string): boolean {
    if (this.resultJson !== null) {
      return false
    }

    // OpenCode 2 emits step_finish only for steps that end in tool calls, so the
    // exit code decides the outcome of a stream without a final one.
    if (this.agentType === 'opencode' && this.openCodeResponseParts.length > 0) {
      this.resultJson = {
        type: 'result',
        result: this.openCodeResponseParts.join(''),
        status: 'success',
      }
      return true
    }

    if (this.agentType !== 'grok') {
      return false
    }

    try {
      const json: unknown = JSON.parse(output.trim())
      return this.isRecord(json) && this.processGrokLine(json)
    } catch {
      return false
    }
  }

  private processClaudeCompatibleLine(json: Record<string, unknown>): boolean {
    if (json['type'] !== 'result') {
      return false
    }

    const subtype = json['subtype']
    const isError =
      json['is_error'] === true ||
      json['status'] === 'error' ||
      (typeof subtype === 'string' && subtype.startsWith('error_'))

    if (isError) {
      const normalizedError = this.normalizeError(json)
      const errorMessage =
        (typeof json['error'] === 'string' && json['error']) ||
        (typeof json['result'] === 'string' && json['result']) ||
        normalizedError['error']
      this.resultJson = {
        ...json,
        ...normalizedError,
        subtype: typeof subtype === 'string' ? subtype : 'error',
        status: 'error',
        error: errorMessage,
      }
      return true
    }

    if (typeof json['result'] !== 'string') {
      return false
    }

    this.resultJson = json
    return true
  }

  private processGeminiLine(json: Record<string, unknown>): boolean {
    if (
      json['type'] === 'message' &&
      json['role'] === 'assistant' &&
      typeof json['content'] === 'string'
    ) {
      this.geminiResponseParts.push(json['content'])
      return false
    }

    if (json['type'] !== 'result') {
      return false
    }

    if (json['status'] === 'error') {
      this.resultJson = this.normalizeError(json)
      return true
    }

    this.resultJson = {
      type: 'result',
      result: this.geminiResponseParts.join(''),
      stats: json['stats'],
      status: json['status'],
    }
    return true
  }

  private processCodexLine(json: Record<string, unknown>): boolean {
    if (json['type'] === 'error' || json['type'] === 'turn.failed') {
      this.resultJson = this.normalizeError(json)
      return true
    }

    if (json['type'] === 'item.completed') {
      const item = json['item']
      if (
        this.isRecord(item) &&
        item['type'] === 'agent_message' &&
        typeof item['text'] === 'string'
      ) {
        this.codexAgentMessages.push(item['text'])
      }
      return false
    }

    if (json['type'] !== 'turn.completed') {
      return false
    }

    this.resultJson = {
      type: 'result',
      result: this.codexAgentMessages.join('\n'),
      usage: json['usage'],
      status: 'success',
    }
    return true
  }

  private processGrokLine(json: Record<string, unknown>): boolean {
    if (json['type'] === 'error') {
      this.resultJson = this.normalizeError(json)
      return true
    }

    const result = this.normalizeGrokOutput(json)
    if (!result) {
      return false
    }

    this.resultJson = result
    return true
  }

  private processAntigravityLine(json: Record<string, unknown>): boolean {
    if (json['event'] !== 'result') {
      return false
    }

    const payload = json['result']
    if (!this.isRecord(payload) || typeof payload['response'] !== 'string') {
      return false
    }

    const status = payload['status']
    if (status === 'SUCCESS') {
      // Headless agy can report SUCCESS after denying a tool with no answer.
      const denied = payload['denied_actions']
      if (!payload['response'].trim() && Array.isArray(denied) && denied.length > 0) {
        const actions = denied.flatMap((item: unknown) =>
          this.isRecord(item) && typeof item['action'] === 'string' ? [item['action']] : []
        )
        this.resultJson = {
          ...this.normalizeError({
            error: `Antigravity denied: ${actions.join(', ') || 'unknown action'}`,
          }),
          status: 'error',
        }
        return true
      }
      this.resultJson = {
        type: 'result',
        result: payload['response'],
        status: 'success',
      }
      return true
    }

    if (
      status === 'CANCELED' ||
      status === 'INTERRUPTED' ||
      status === 'WAITING' ||
      status === 'RUNNING'
    ) {
      this.resultJson = {
        type: 'result',
        result: payload['response'],
        status: 'partial',
      }
      return true
    }

    const error =
      (typeof payload['error'] === 'string' && payload['error']) ||
      payload['response'] ||
      `Antigravity execution failed with status: ${typeof status === 'string' ? status : 'UNKNOWN'}`
    this.resultJson = {
      type: 'result',
      subtype: 'error',
      is_error: true,
      status: 'error',
      error,
    }
    return true
  }

  private processOpenCodeLine(json: Record<string, unknown>): boolean {
    if (json['type'] === 'error') {
      this.resultJson = this.normalizeError(json)
      return true
    }

    const part = json['part']
    if (!this.isRecord(part)) {
      return false
    }

    if (json['type'] === 'text') {
      if (typeof part['text'] === 'string') {
        this.openCodeResponseParts.push(part['text'])
      }
      return false
    }

    if (json['type'] !== 'step_finish') {
      return false
    }

    const reason = part['reason']
    if (reason === 'tool-calls' || reason === undefined || reason === null) {
      return false
    }

    this.resultJson = {
      type: 'result',
      result: this.openCodeResponseParts.join(''),
      status: reason === 'stop' ? 'success' : 'partial',
      stop_reason: reason,
    }
    return true
  }

  private processCommandCodeLine(json: Record<string, unknown>): boolean {
    if (json['type'] !== 'result') {
      return false
    }

    const subtype = json['subtype']
    if (subtype === 'success' || subtype === 'max_turns') {
      const result: Record<string, unknown> = {
        type: 'result',
        result: typeof json['finalText'] === 'string' ? json['finalText'] : '',
        status: subtype === 'success' ? 'success' : 'partial',
      }
      if (typeof json['stopReason'] === 'string') {
        result['stop_reason'] = json['stopReason']
      }
      if (typeof json['sessionId'] === 'string') {
        result['session_id'] = json['sessionId']
      }
      this.resultJson = result
      return true
    }

    this.resultJson = {
      type: 'result',
      subtype: 'error',
      is_error: true,
      status: 'error',
      error:
        typeof json['error'] === 'string'
          ? json['error']
          : `Command Code execution failed${typeof subtype === 'string' ? `: ${subtype}` : ''}`,
    }
    return true
  }

  private processMCodeLine(json: Record<string, unknown>): boolean {
    if (json['type'] !== 'exec.result') {
      return false
    }

    const status = json['status']
    if (status === 'succeeded') {
      this.resultJson = {
        type: 'result',
        result: typeof json['output'] === 'string' ? json['output'] : '',
        status: 'success',
      }
      return true
    }

    // Unfinished runs omit output and leave the reason on stderr.
    const error = this.isRecord(json['error']) ? json['error'] : undefined
    this.resultJson = {
      type: 'result',
      subtype: 'error',
      is_error: true,
      status: 'error',
      error:
        firstNonEmptyString(error?.['message']) ??
        `MCode execution failed with status: ${typeof status === 'string' ? status : 'unknown'}`,
    }
    return true
  }

  private processPiLine(json: Record<string, unknown>): boolean {
    const message = json['message']
    if (json['type'] === 'message_end' && this.isRecord(message)) {
      if (message['role'] === 'assistant') {
        this.piLastAssistantMessage = message
      }
      return false
    }
    // Pi can retry or recover after a failed message until it settles.
    if (json['type'] !== 'agent_settled' || this.piLastAssistantMessage === null) {
      return false
    }

    const lastMessage = this.piLastAssistantMessage
    const errorMessage = firstNonEmptyString(lastMessage['errorMessage'])
    const stopReason = lastMessage['stopReason']
    const completed = stopReason === 'stop'
    // Pi pairs an aborted stop with errorMessage, so only a length stop is partial.
    const truncated = stopReason === 'length'
    if (errorMessage !== undefined || !(completed || truncated)) {
      this.resultJson = {
        type: 'result',
        subtype: 'error',
        is_error: true,
        status: 'error',
        error:
          errorMessage ??
          `Pi execution failed with stop reason: ${typeof stopReason === 'string' ? stopReason : 'unknown'}`,
      }
      return true
    }

    const content = lastMessage['content']
    const text = Array.isArray(content)
      ? content
          .filter((part) => this.isRecord(part) && part['type'] === 'text')
          .map((part) => (typeof part['text'] === 'string' ? part['text'] : ''))
          .join('')
      : ''
    this.resultJson = {
      type: 'result',
      result: text,
      status: completed ? 'success' : 'partial',
      stop_reason: stopReason,
    }
    return true
  }

  private normalizeError(json: Record<string, unknown>): Record<string, unknown> {
    const error = this.isRecord(json['error']) ? json['error'] : undefined
    const errorData = error && this.isRecord(error['data']) ? error['data'] : undefined
    const message =
      firstNonEmptyString(
        json['message'],
        error?.['message'],
        errorData?.['message'],
        json['error'],
        json['result'],
        json['subtype']
      ) ?? 'Agent execution failed'
    const errorType = firstNonEmptyString(error?.['name'], error?.['type'])
    const errorRef = firstNonEmptyString(errorData?.['ref'], error?.['ref'], json['ref'])
    const sessionId = firstNonEmptyString(json['sessionID'], json['session_id'])

    const context: string[] = []
    if (errorRef) {
      context.push(`ref: ${errorRef}`)
    }
    if (sessionId) {
      context.push(`sessionID: ${sessionId}`)
    }
    const formattedMessage = `${errorType ? `${errorType}: ` : ''}${message}${
      context.length > 0 ? ` (${context.join(', ')})` : ''
    }`

    return {
      type: 'result',
      subtype: 'error',
      is_error: true,
      error: formattedMessage,
      ...(errorType && { error_type: errorType }),
      ...(errorRef && { error_ref: errorRef }),
      ...(sessionId && { session_id: sessionId }),
      ...(json['stats'] !== undefined && { stats: json['stats'] }),
    }
  }

  private normalizeGrokOutput(json: Record<string, unknown>): Record<string, unknown> | null {
    if (typeof json['text'] !== 'string') {
      return null
    }

    const result: Record<string, unknown> = {
      type: 'result',
      result: json['text'],
      status: json['stopReason'] === 'EndTurn' ? 'success' : 'partial',
    }

    if (typeof json['stopReason'] === 'string') {
      result['stop_reason'] = json['stopReason']
    }
    if (typeof json['sessionId'] === 'string') {
      result['session_id'] = json['sessionId']
    }
    if (typeof json['requestId'] === 'string') {
      result['request_id'] = json['requestId']
    }

    return result
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  }

  getResult(): unknown {
    return this.resultJson
  }
}
