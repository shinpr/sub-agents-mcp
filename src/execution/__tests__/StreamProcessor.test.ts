import { StreamProcessor } from '../StreamProcessor.js'

describe('StreamProcessor', () => {
  let processor: StreamProcessor

  beforeEach(() => {
    processor = new StreamProcessor('cursor')
  })

  describe('JSON processing', () => {
    it.each([
      {
        agentType: 'cursor',
        line: '{"type":"result","subtype":"success","is_error":false,"duration_ms":6928,"result":"4","session_id":"bf18d32c-fd61-4890-b7ba-bd64effd86bd","request_id":"9f5d1b48-9338-4bc0-ab87-8f9d2a22965a"}',
        expected: {
          type: 'result',
          subtype: 'success',
          is_error: false,
          duration_ms: 6928,
          result: '4',
          session_id: 'bf18d32c-fd61-4890-b7ba-bd64effd86bd',
          request_id: '9f5d1b48-9338-4bc0-ab87-8f9d2a22965a',
        },
      },
      {
        agentType: 'claude',
        line: '{"type":"result","subtype":"success","is_error":false,"duration_ms":2856,"result":"Hi!","session_id":"711419a4-3a19-4448-aa4a-31de7c4fa7a5"}',
        expected: {
          type: 'result',
          subtype: 'success',
          is_error: false,
          duration_ms: 2856,
          result: 'Hi!',
          session_id: '711419a4-3a19-4448-aa4a-31de7c4fa7a5',
        },
      },
    ] as const)(
      'should detect and store the $agentType result JSON',
      ({ agentType, line, expected }) => {
        processor = new StreamProcessor(agentType)

        expect(processor.processLine(line)).toBe(true)
        expect(processor.getResult()).toEqual(expected)
      }
    )

    it('should ignore subsequent JSONs after finding result type', () => {
      const json1 = '{"type": "result", "result": "First JSON", "status": "success"}'
      const json2 = '{"type": "result", "result": "Second JSON", "status": "also success"}'

      expect(processor.processLine(json1)).toBe(true)
      expect(processor.processLine(json2)).toBe(false)

      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'First JSON',
        status: 'success',
      })
    })

    it('should handle cursor-agent error JSON format', () => {
      const cursorErrorJson =
        '{"type":"result","subtype":"error","is_error":true,"duration_ms":1234,"error":"An error occurred","error_type":"execution_error","session_id":"bf18d32c-fd61-4890-b7ba-bd64effd86bd","request_id":"9f5d1b48-9338-4bc0-ab87-8f9d2a22965a"}'

      expect(processor.processLine(cursorErrorJson)).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        subtype: 'error',
        is_error: true,
        status: 'error',
        duration_ms: 1234,
        error: 'An error occurred',
        error_type: 'execution_error',
        session_id: 'bf18d32c-fd61-4890-b7ba-bd64effd86bd',
        request_id: '9f5d1b48-9338-4bc0-ab87-8f9d2a22965a',
      })
    })

    it('should handle gemini stream-json format by accumulating assistant messages', () => {
      processor = new StreamProcessor('gemini')
      const initJson =
        '{"type":"init","timestamp":"2025-12-08T01:58:05.481Z","session_id":"abc123","model":"auto"}'
      const userMessageJson =
        '{"type":"message","timestamp":"2025-12-08T01:58:05.481Z","role":"user","content":"say hello"}'
      const assistantDelta1 =
        '{"type":"message","timestamp":"2025-12-08T01:58:09.614Z","role":"assistant","content":"Hello! ","delta":true}'
      const assistantDelta2 =
        '{"type":"message","timestamp":"2025-12-08T01:58:09.642Z","role":"assistant","content":"How can I help you?","delta":true}'
      const resultJson =
        '{"type":"result","timestamp":"2025-12-08T01:58:09.651Z","status":"success","stats":{"total_tokens":100}}'

      expect(processor.processLine(initJson)).toBe(false)
      expect(processor.processLine(userMessageJson)).toBe(false)
      expect(processor.processLine(assistantDelta1)).toBe(false)
      expect(processor.processLine(assistantDelta2)).toBe(false)

      expect(processor.processLine(resultJson)).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Hello! How can I help you?',
        status: 'success',
        stats: { total_tokens: 100 },
      })
    })

    it('should normalize an Antigravity success result', () => {
      processor = new StreamProcessor('antigravity')

      expect(processor.processLine('{"event":"init","conversation_id":"c1"}')).toBe(false)
      expect(
        processor.processLine('{"event":"result","result":{"status":"SUCCESS","response":"Done"}}')
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Done',
        status: 'success',
      })
    })

    it.each(['CANCELED', 'INTERRUPTED', 'WAITING', 'RUNNING'])(
      'should normalize Antigravity %s as partial',
      (status) => {
        processor = new StreamProcessor('antigravity')

        expect(
          processor.processLine(
            JSON.stringify({ event: 'result', result: { status, response: 'Progress' } })
          )
        ).toBe(true)
        expect(processor.getResult()).toEqual({
          type: 'result',
          result: 'Progress',
          status: 'partial',
        })
      }
    )

    it.each([
      { response: 'Done', denied_actions: [{ action: 'command' }] },
      { response: '', denied_actions: [] },
    ])('preserves Antigravity success for $response with $denied_actions', (payload) => {
      processor = new StreamProcessor('antigravity')
      processor.processLine(
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', ...payload } })
      )
      expect(processor.getResult()).toMatchObject({ status: 'success', result: payload.response })
    })

    it('should normalize an Antigravity error for the MCP error contract', () => {
      processor = new StreamProcessor('antigravity')

      expect(
        processor.processLine(
          '{"event":"result","result":{"status":"ERROR","response":"","error":"Authentication required"}}'
        )
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        subtype: 'error',
        is_error: true,
        status: 'error',
        error: 'Authentication required',
      })
    })

    it('should treat an unknown Antigravity terminal status as an observable error', () => {
      processor = new StreamProcessor('antigravity')

      expect(
        processor.processLine('{"event":"result","result":{"status":"INVALID","response":""}}')
      ).toBe(true)
      expect(processor.getResult()).toMatchObject({
        is_error: true,
        status: 'error',
        error: 'Antigravity execution failed with status: INVALID',
      })
    })

    it('should not treat typeless cursor JSON as terminal', () => {
      const legacyJson = '{"response": "Legacy output", "status": "complete"}'

      expect(processor.processLine(legacyJson)).toBe(false)
      expect(processor.getResult()).toBeNull()
    })

    it('should not apply Grok result parsing to Claude events', () => {
      processor = new StreamProcessor('claude')

      expect(
        processor.processLine(
          '{"type":"system","text":"Background operation completed","stopReason":"EndTurn"}'
        )
      ).toBe(false)
      expect(processor.getResult()).toBeNull()
    })

    it('should preserve Claude terminal errors as errors', () => {
      processor = new StreamProcessor('claude')

      expect(
        processor.processLine(
          '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Authentication required"}'
        )
      ).toBe(true)
      expect(processor.getResult()).toMatchObject({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        status: 'error',
        error: 'Authentication required',
      })
    })

    it('should normalize single-line grok JSON output', () => {
      processor = new StreamProcessor('grok')
      const grokJson =
        '{"text":"Grok output","stopReason":"EndTurn","sessionId":"session-123","requestId":"request-123"}'

      expect(processor.processLine(grokJson)).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Grok output',
        status: 'success',
        stop_reason: 'EndTurn',
        session_id: 'session-123',
        request_id: 'request-123',
      })
    })

    it('should mark Grok text without a stop reason as partial', () => {
      processor = new StreamProcessor('grok')

      expect(processor.processLine('{"text":"Work in progress"}')).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Work in progress',
        status: 'partial',
      })
    })

    it('should extract only agent_message text from codex output stream', () => {
      processor = new StreamProcessor('codex')
      const codexOutputStream = [
        '{"type":"thread.started","thread_id":"019b1291-a763-74a1-bffe-39670dad4b6b"}',
        '{"type":"turn.started"}',
        '{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"**Listing sandbox contents**"}}',
        '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"/bin/zsh -lc ls"}}',
        '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"/bin/zsh -lc ls","aggregated_output":"file1\\nfile2\\n","exit_code":0}}',
        '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Files: file1, file2"}}',
        '{"type":"turn.completed","usage":{"input_tokens":500,"output_tokens":50}}',
      ]

      for (const line of codexOutputStream) {
        processor.processLine(line)
      }

      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Files: file1, file2',
        usage: { input_tokens: 500, output_tokens: 50 },
        status: 'success',
      })
    })

    it('should collect OpenCode text across tool steps until stop', () => {
      processor = new StreamProcessor('opencode')
      expect(processor.processLine('{"type":"step_start","part":{}}')).toBe(false)
      expect(processor.processLine('{"type":"text","part":{"text":"part 1"}}')).toBe(false)
      expect(processor.processLine('{"type":"step_finish","part":{"reason":"tool-calls"}}')).toBe(
        false
      )
      expect(processor.processLine('{"type":"text","part":{"text":"part 2"}}')).toBe(false)
      expect(processor.processLine('{"type":"step_finish","part":{"reason":"stop"}}')).toBe(true)

      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'part 1part 2',
        status: 'success',
        stop_reason: 'stop',
      })
    })

    it('should mark a non-stop OpenCode finish as partial', () => {
      processor = new StreamProcessor('opencode')
      expect(processor.processLine('{"type":"text","part":{"text":"truncated"}}')).toBe(false)
      expect(processor.processLine('{"type":"step_finish","part":{"reason":"length"}}')).toBe(true)

      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'truncated',
        status: 'partial',
        stop_reason: 'length',
      })
    })

    it('should leave the outcome to the exit code when OpenCode ends without a final finish event', () => {
      processor = new StreamProcessor('opencode')
      expect(processor.processLine('{"type":"text","part":{"text":"work in progress"}}')).toBe(
        false
      )

      expect(
        processor.processCompleteOutput('{"type":"text","part":{"text":"work in progress"}}\n')
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'work in progress',
        status: 'success',
      })
    })

    it('should normalize OpenCode error events with diagnostic context', () => {
      processor = new StreamProcessor('opencode')
      const openCodeError =
        '{"type":"error","timestamp":1784020603139,"sessionID":"ses_0a015ef55ffePMBqnSUUKOWwRG","error":{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details.","ref":"err_c481aeec"}}}'

      expect(processor.processLine(openCodeError)).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        subtype: 'error',
        is_error: true,
        error:
          'UnknownError: Unexpected server error. Check server logs for details. (ref: err_c481aeec, sessionID: ses_0a015ef55ffePMBqnSUUKOWwRG)',
        error_type: 'UnknownError',
        error_ref: 'err_c481aeec',
        session_id: 'ses_0a015ef55ffePMBqnSUUKOWwRG',
      })
    })

    it('should normalize a Command Code success result', () => {
      processor = new StreamProcessor('command-code')

      expect(
        processor.processLine(
          '{"type":"event","event":{"type":"tool_running","toolName":"read_file"}}'
        )
      ).toBe(false)
      expect(
        processor.processLine(
          '{"type":"result","subtype":"success","sessionId":"session-1","stopReason":"end_turn","finalText":"DONE","usage":{},"durationMs":12}'
        )
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'DONE',
        status: 'success',
        stop_reason: 'end_turn',
        session_id: 'session-1',
      })
    })

    it('should normalize Command Code max_turns as partial', () => {
      processor = new StreamProcessor('command-code')

      expect(
        processor.processLine(
          '{"type":"result","subtype":"max_turns","stopReason":"max_turns","finalText":"progress","usage":{},"durationMs":12}'
        )
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'progress',
        status: 'partial',
        stop_reason: 'max_turns',
      })
    })

    it('should normalize a Command Code error for the MCP error contract', () => {
      processor = new StreamProcessor('command-code')

      expect(
        processor.processLine(
          '{"type":"result","subtype":"error","finalText":"","error":"Not authenticated","usage":{},"durationMs":2}'
        )
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        subtype: 'error',
        is_error: true,
        status: 'error',
        error: 'Not authenticated',
      })
    })

    it('should report an unfinished MCode run as an error naming its status', () => {
      processor = new StreamProcessor('mcode')

      expect(processor.processLine('{"type":"exec.result","status":"limit_exceeded"}')).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        subtype: 'error',
        is_error: true,
        status: 'error',
        error: 'MCode execution failed with status: limit_exceeded',
      })
    })

    it('should take the Pi result from the last assistant message once Pi settles', () => {
      processor = new StreamProcessor('pi')

      expect(
        processor.processLine(
          '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"529 overloaded"}}'
        )
      ).toBe(false)
      expect(
        processor.processLine(
          '{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"errorMessage":"529 overloaded"}'
        )
      ).toBe(false)
      expect(
        processor.processLine(
          '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"DONE"}],"stopReason":"stop"}}'
        )
      ).toBe(false)
      expect(
        processor.processLine('{"type":"message_end","message":{"role":"toolResult","content":[]}}')
      ).toBe(false)
      expect(processor.processLine('{"type":"agent_settled","aborted":false}')).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'DONE',
        status: 'success',
        stop_reason: 'stop',
      })
    })

    it('should report a Pi length stop as partial', () => {
      processor = new StreamProcessor('pi')

      processor.processLine(
        '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"progress"}],"stopReason":"length"}}'
      )
      expect(processor.processLine('{"type":"agent_settled","aborted":false}')).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'progress',
        status: 'partial',
        stop_reason: 'length',
      })
    })

    it('should normalize Codex turn.failed events', () => {
      processor = new StreamProcessor('codex')
      expect(
        processor.processLine(
          '{"type":"turn.failed","error":{"message":"The model is unavailable"}}'
        )
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        subtype: 'error',
        is_error: true,
        error: 'The model is unavailable',
      })
    })

    it.each(['codex', 'grok'] as const)(
      'should normalize top-level %s error events',
      (agentType) => {
        processor = new StreamProcessor(agentType)
        expect(processor.processLine('{"type":"error","message":"Unknown model id"}')).toBe(true)
        expect(processor.getResult()).toEqual({
          type: 'result',
          subtype: 'error',
          is_error: true,
          error: 'Unknown model id',
        })
      }
    )

    it('should normalize Gemini result errors', () => {
      processor = new StreamProcessor('gemini')
      expect(
        processor.processLine(
          '{"type":"result","status":"error","error":{"type":"unknown","message":"Model not found"},"stats":{"total_tokens":0}}'
        )
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        subtype: 'error',
        is_error: true,
        error: 'unknown: Model not found',
        error_type: 'unknown',
        stats: { total_tokens: 0 },
      })
    })

    it('should ignore non-fatal Codex error items and allow the turn to complete', () => {
      processor = new StreamProcessor('codex')
      expect(processor.processLine('{"type":"thread.started","thread_id":"thread-1"}')).toBe(false)
      expect(
        processor.processLine(
          '{"type":"item.completed","item":{"id":"item-1","type":"error","message":"stream lagged"}}'
        )
      ).toBe(false)
      expect(
        processor.processLine(
          '{"type":"item.completed","item":{"id":"item-2","type":"agent_message","text":"Done"}}'
        )
      ).toBe(false)
      expect(
        processor.processLine(
          '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
        )
      ).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Done',
        usage: { input_tokens: 1, output_tokens: 1 },
        status: 'success',
      })
    })

    it('should concatenate multiple agent_messages with newlines', () => {
      processor = new StreamProcessor('codex')
      const codexOutputStream = [
        '{"type":"thread.started","thread_id":"019b1292-47b5-7bf3-8f7a-ef0986d5b982"}',
        '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Message 1"}}',
        '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Message 2"}}',
        '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":20}}',
      ]

      for (const line of codexOutputStream) {
        processor.processLine(line)
      }

      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Message 1\nMessage 2',
        usage: { input_tokens: 100, output_tokens: 20 },
        status: 'success',
      })
    })
  })

  describe('Line handling', () => {
    it('should ignore empty lines', () => {
      expect(processor.processLine('')).toBe(false)
      expect(processor.processLine('   ')).toBe(false)
      expect(processor.processLine('\n')).toBe(false)
      expect(processor.getResult()).toBeNull()
    })

    it('should ignore non-JSON lines', () => {
      expect(processor.processLine('plain text output')).toBe(false)
      expect(processor.processLine('Error: something went wrong')).toBe(false)
      expect(processor.processLine('Starting agent...')).toBe(false)
      expect(processor.getResult()).toBeNull()
    })

    it('should handle malformed JSON gracefully', () => {
      expect(processor.processLine('{invalid json')).toBe(false)
      expect(processor.processLine('{"incomplete": ')).toBe(false)
      expect(processor.processLine('null')).toBe(false)
      expect(processor.getResult()).toBeNull()
    })
  })

  describe('Complete output handling', () => {
    it('should normalize pretty-printed grok JSON output after process exit', () => {
      processor = new StreamProcessor('grok')
      expect(
        processor.processCompleteOutput(
          '{\n' +
            '  "text": "Grok output",\n' +
            '  "stopReason": "EndTurn",\n' +
            '  "sessionId": "session-123",\n' +
            '  "requestId": "request-123"\n' +
            '}'
        )
      ).toBe(true)

      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Grok output',
        status: 'success',
        stop_reason: 'EndTurn',
        session_id: 'session-123',
        request_id: 'request-123',
      })
    })

    it('should mark grok non-EndTurn output as partial', () => {
      processor = new StreamProcessor('grok')
      expect(
        processor.processCompleteOutput('{"text":"Progress only","stopReason":"Cancelled"}')
      ).toBe(true)

      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'Progress only',
        status: 'partial',
        stop_reason: 'Cancelled',
      })
    })

    it('should ignore complete output when it is not grok JSON', () => {
      processor = new StreamProcessor('grok')
      expect(processor.processCompleteOutput('plain text output')).toBe(false)
      expect(processor.processCompleteOutput('{"response":"legacy"}')).toBe(false)
      expect(processor.getResult()).toBeNull()
    })
  })

  describe('Edge cases', () => {
    it('should process terminal lines with leading/trailing whitespace', () => {
      const jsonWithWhitespace = '  {"type":"result","result":"value"}  '

      expect(processor.processLine(jsonWithWhitespace)).toBe(true)
      expect(processor.getResult()).toEqual({
        type: 'result',
        result: 'value',
      })
    })
  })
})
