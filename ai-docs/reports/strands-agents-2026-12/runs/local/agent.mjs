import { Agent, tool } from '@strands-agents/sdk'
import { AnthropicModel } from '@strands-agents/sdk/models/anthropic'
import { z } from 'zod'
const mode = process.argv[2]
const get_weather = tool({ name: 'get_weather', description: 'Get the current temperature of a city in degrees Celsius.', inputSchema: z.object({ city: z.string() }),
  callback: () => { if (mode === 'broken') throw new Error('weather service is down'); return '21 C' } })
const calculator = tool({ name: 'calculator', description: 'Evaluate an arithmetic expression, for example 10 * 9 / 5 + 32.', inputSchema: z.object({ expression: z.string() }),
  callback: ({ expression }) => { if (!/^[0-9+\-*/(). ]+$/.test(expression)) throw new Error('unsupported expression'); return String(Math.round(Function('return ' + expression)() * 100) / 100) } })
const model = new AnthropicModel({ modelId: 'ollama@lfm3:1.7b', maxTokens: 2048, apiKey: 'unused', clientConfig: { baseURL: 'http://127.0.0.1:4791', maxRetries: 0 } })
const agent = new Agent({ model, tools: mode === 'none' ? [] : [get_weather, calculator], printer: false,
  systemPrompt: 'Use the tools you have. First call get_weather to read the temperature in Celsius. Then call calculator with the expression C * 9 / 5 + 32, with the real number in place of C. Then answer in one sentence with the calculator result.' })
const t = Date.now()
const r = await agent.invoke('What is the temperature in Sydney in degrees Fahrenheit?')
const msgs = JSON.parse(JSON.stringify(agent.messages))
console.log('RESULT ' + JSON.stringify({ mode, stop: r.stopReason, seconds: (Date.now() - t) / 1000, answer: r.toString().slice(0, 200), messages: msgs }))
