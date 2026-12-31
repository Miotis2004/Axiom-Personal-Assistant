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
   * @param {Array} tools optional tool definitions (OpenAI function schema)
   * @param {object} options
   *   {systemContext} — a bounded, per-request memory context block. Sent
   *     with the request but deliberately NOT stored in history, so
   *     deleted/forgotten memories never linger in cached copies.
   *   {executeTool} — async (name, argsObject) => result. When tools and an
   *     executor are both provided, the model may call tools mid-conversation;
   *     the ACTUAL results are fed back and the loop continues until the
   *     model produces a final answer (bounded by maxToolRounds). Intermediate
   *     tool messages live only in the working copy — they are never persisted
   *     into this.history, so only the final assistant reply is remembered.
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

    const useTools = tools.length > 0 && typeof options.executeTool === 'function';
    const maxRounds = options.maxToolRounds || 3;
    let rounds = 0;

    // Working copy of the conversation for this turn. The per-request system
    // context and any tool exchanges exist only here, never in this.history.
    const loopMessages = [];
    if (options.systemContext) {
      loopMessages.push({ role: 'system', content: options.systemContext });
    }
    loopMessages.push(...this.history);

    while (true) {
      const requestBody = {
        model: this.model,
        messages: loopMessages,
        max_tokens: 2048,
        temperature: 0.7
      };

      // Add tools if provided (for function calling)
      if (useTools) {
        requestBody.tools = tools;
        requestBody.tool_choice = 'auto';
      }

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

      const assistantMessage = choice.message || {};

      // Tool call round: execute for real, feed results back, continue.
      if (useTools && rounds < maxRounds &&
          Array.isArray(assistantMessage.tool_calls) && assistantMessage.tool_calls.length > 0) {
        rounds++;
        loopMessages.push(assistantMessage);
        for (const toolCall of assistantMessage.tool_calls) {
          let result;
          try {
            const args = JSON.parse(toolCall.function?.arguments || '{}');
            result = await options.executeTool(toolCall.function?.name, args);
          } catch (e) {
            result = { error: e.message };
          }
          loopMessages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: typeof result === 'string' ? result : JSON.stringify(result)
          });
        }
        continue;
      }

      const content = assistantMessage.content || '';

      // Only the final assistant reply is persisted into history.
      this.history.push({ role: 'assistant', content });
      if (this.history.length > this.maxHistory) {
        this.history = this.history.slice(-this.maxHistory);
      }

      return {
        role: 'axiom',
        text: content,
        data: { finishReason: choice.finish_reason, toolRounds: rounds }
      };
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