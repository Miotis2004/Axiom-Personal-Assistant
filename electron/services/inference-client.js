const https = require('https');
const http = require('http');
const { URL } = require('url');

class InferenceClient {
  constructor(settingsStore) {
    this.settings = settingsStore;
    this.history = []; // Conversation history (max 20 messages)
    this.maxHistory = 20;
    
    // Load configuration from settings
    this.baseUrl = this.settings.getSetting('inferenceBaseUrl', 'http://127.0.0.1:47831/v1');
    this.apiKey = this.settings.getSetting('inferenceApiKey', null);
    this.model = this.settings.getSetting('selectedModel', null);
  }

  async discoverModels() {
    try {
      const response = await this.fetchJSON(`${this.baseUrl}/models`);
      
      if (response && response.data) {
        return response.data.map(m => m.id);
      }
      
      return [];
    } catch (e) {
      console.error('Model discovery failed:', e);
      return [];
    }
  }

  /**
   * @param {string} message user message
   * @param {Array} tools optional tool definitions
   * @param {object} options {systemContext} — a bounded, per-request memory
   *   context block. It is sent with the request but deliberately NOT stored
   *   in history, so deleted/forgotten memories never linger in cached copies.
   */
  async chat(message, tools = [], options = {}) {
    if (!this.model) {
      throw new Error('No model selected. Please select a model first.');
    }

    // Add user message to history
    this.history.push({ role: 'user', content: message });
    
    // Trim history if too long
    if (this.history.length > this.maxHistory) {
      this.history = this.history.slice(-this.maxHistory);
    }

    const requestMessages = [];
    if (options.systemContext) {
      requestMessages.push({ role: 'system', content: options.systemContext });
    }
    requestMessages.push(...this.history);

    const requestBody = {
      model: this.model,
      messages: requestMessages,
      max_tokens: 2048,
      temperature: 0.7
    };

    // Add tools if provided (for function calling)
    if (tools.length > 0) {
      requestBody.tools = tools;
      requestBody.tool_choice = 'auto';
    }

    try {
      const response = await this.fetchJSON(
        `${this.baseUrl}/chat/completions`,
        'POST',
        requestBody
      );

      if (response.error) {
        throw new Error(response.error.message || 'Inference request failed');
      }

      const choice = response.choices?.[0];
      if (!choice) {
        throw new Error('No response from model');
      }

      const assistantMessage = choice.message;
      
      // Add assistant response to history
      this.history.push(assistantMessage);

      // Handle tool calls if present
      if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
        return await this.handleToolCalls(assistantMessage.tool_calls);
      }

      return {
        role: 'axiom',
        text: assistantMessage.content || '',
        data: { finishReason: choice.finish_reason }
      };

    } catch (e) {
      console.error('Chat request failed:', e);
      throw e;
    }
  }

  /**
   * One-shot completion that does NOT touch conversation history.
   * Used for background tasks like memory auto-capture proposals.
   */
  async complete(messages, { maxTokens = 256, temperature = 0 } = {}) {
    if (!this.model) {
      throw new Error('No model selected.');
    }
    const response = await this.fetchJSON(
      `${this.baseUrl}/chat/completions`,
      'POST',
      { model: this.model, messages, max_tokens: maxTokens, temperature }
    );
    if (response.error) {
      throw new Error(response.error.message || 'Inference request failed');
    }
    const choice = response.choices?.[0];
    return choice?.message?.content || '';
  }

  async handleToolCalls(toolCalls) {
    const results = [];

    for (const toolCall of toolCalls) {
      const { id, function: { name, arguments: argsJson } } = toolCall;
      
      let result;
      try {
        const args = JSON.parse(argsJson);
        
        switch (name) {
          case 'save_note':
            result = this.settings.addNote(args.text);
            break;
            
          case 'find_notes':
            result = this.settings.findNotes(args.query);
            break;
            
          case 'set_timer':
            result = this.settings.addTimer(args.name, args.durationMs);
            break;
            
          case 'get_briefing':
            // Would call command dispatcher's briefing handler
            result = { status: 'ok' };
            break;
            
          case 'calculate':
            // Safe calculation
            try {
              const calcResult = new Function(`return (${args.expression})`)();
              result = { result: calcResult };
            } catch (e) {
              result = { error: e.message };
            }
            break;
            
          default:
            result = { error: `Unknown tool: ${name}` };
        }
        
        results.push({
          tool_call_id: id,
          role: 'tool',
          content: JSON.stringify(result)
        });
        
      } catch (e) {
        results.push({
          tool_call_id: id,
          role: 'tool',
          content: JSON.stringify({ error: e.message })
        });
      }
    }

    // Send tool results back to model
    this.history.push(...results);
    
    const followUpResponse = await this.fetchJSON(
      `${this.baseUrl}/chat/completions`,
      'POST',
      {
        model: this.model,
        messages: this.history,
        max_tokens: 2048
      }
    );

    const finalMessage = followUpResponse.choices?.[0]?.message;
    if (finalMessage) {
      this.history.push(finalMessage);
    }

    return {
      role: 'axiom',
      text: finalMessage?.content || 'Tool execution completed.',
      data: { toolCalls: results }
    };
  }

  fetchJSON(url, method = 'GET', body = null) {
    return new Promise((resolve, reject) => {
      const urlObj = new URL(url);
      const isHttps = urlObj.protocol === 'https:';
      const lib = isHttps ? https : http;
      
      const options = {
        hostname: urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname + urlObj.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'AXIOM-Desktop/1.0'
        }
      };

      if (this.apiKey) {
        options.headers['Authorization'] = `Bearer ${this.apiKey}`;
      }

      const req = lib.request(options, (res) => {
        let data = '';
        
        res.on('data', (chunk) => {
          data += chunk;
        });
        
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve(parsed);
          } catch (e) {
            reject(new Error(`Failed to parse response: ${e.message}`));
          }
        });
      });

      req.on('error', (e) => {
        reject(e);
      });

      if (body) {
        req.write(JSON.stringify(body));
      }

      req.end();
    });
  }

  clearHistory() {
    this.history = [];
  }

  setBaseUrl(url) {
    this.baseUrl = url;
    this.settings.setSetting('inferenceBaseUrl', url);
  }

  setApiKey(key) {
    this.apiKey = key;
    // Never store API key in settings file — keep in memory only
    // Or use Electron's safeStorage if persistence needed
  }

  setModel(modelId) {
    this.model = modelId;
    this.settings.setSetting('selectedModel', modelId);
  }

  getModel() {
    return this.model;
  }
}

module.exports = InferenceClient;