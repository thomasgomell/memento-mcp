import axios from 'axios';
import { EmbeddingService, type EmbeddingModelInfo } from './EmbeddingService.js';
import { logger } from '../utils/logger.js';

/**
 * Configuration for the local Ollama embedding service
 */
export interface OllamaEmbeddingConfig {
  /** Base URL of the Ollama server, default http://localhost:11434 */
  baseUrl?: string;
  /** Ollama embedding model, default bge-m3 */
  model?: string;
  /** Expected vector dimensions (must match the vector index) */
  dimensions?: number;
  /** Request timeout in ms */
  timeoutMs?: number;
  /** Truncate longer (Matryoshka) vectors to `dimensions` (env OLLAMA_EMBEDDING_TRUNCATE=true) */
  allowTruncate?: boolean;
}

interface OllamaEmbedResponse {
  model: string;
  embeddings: number[][];
}

/**
 * Embedding service that runs fully local via Ollama (/api/embed).
 * No data leaves the machine.
 */
export class OllamaEmbeddingService extends EmbeddingService {
  private baseUrl: string;
  private model: string;
  private dimensions: number;
  private timeoutMs: number;
  private allowTruncate: boolean;

  constructor(config: OllamaEmbeddingConfig = {}) {
    super();
    this.baseUrl = (config.baseUrl || 'http://localhost:11434').replace(/\/+$/, '');
    this.model = config.model || 'bge-m3';
    this.dimensions = config.dimensions || 1024;
    this.timeoutMs = config.timeoutMs || 120000;
    this.allowTruncate = config.allowTruncate ?? process.env.OLLAMA_EMBEDDING_TRUNCATE === 'true';
  }

  private async embed(input: string | string[]): Promise<number[][]> {
    try {
      const response = await axios.post<OllamaEmbedResponse>(
        `${this.baseUrl}/api/embed`,
        { model: this.model, input, truncate: true },
        { headers: { 'Content-Type': 'application/json' }, timeout: this.timeoutMs }
      );
      const embeddings = response.data?.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length === 0) {
        throw new Error('Invalid response from Ollama - missing embeddings');
      }
      for (let k = 0; k < embeddings.length; k++) {
        // Matryoshka-trained models (e.g. qwen3-embedding) may be truncated to fewer
        // dimensions; the vector is re-normalized afterwards.
        if (embeddings[k].length > this.dimensions && this.allowTruncate) {
          embeddings[k] = embeddings[k].slice(0, this.dimensions);
        }
        const e = embeddings[k];
        if (e.length !== this.dimensions) {
          throw new Error(
            `Ollama model ${this.model} returned ${e.length} dimensions, expected ${this.dimensions}. ` +
              'Set EMBEDDING_DIMENSIONS / NEO4J_VECTOR_DIMENSIONS to match the model.'
          );
        }
        this._normalizeVector(e);
      }
      return embeddings;
    } catch (error: unknown) {
      const ax = error as { isAxiosError?: boolean; response?: { status?: number; data?: unknown }; code?: string; message?: string };
      if (ax.isAxiosError) {
        logger.error('Ollama API error', { status: ax.response?.status, data: ax.response?.data, code: ax.code, message: ax.message });
        if (ax.code === 'ECONNREFUSED') {
          throw new Error(`Ollama not reachable at ${this.baseUrl} - is Ollama running?`);
        }
        if (ax.response?.status === 404) {
          throw new Error(`Ollama model "${this.model}" not found - run: ollama pull ${this.model}`);
        }
        throw new Error(`Ollama API error (${ax.response?.status ?? ax.code ?? 'unknown'}): ${JSON.stringify(ax.response?.data ?? ax.message).substring(0, 200)}`);
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  override async generateEmbedding(text: string): Promise<number[]> {
    logger.debug('Generating embedding (Ollama)', { text: text.substring(0, 50) + '...', model: this.model, baseUrl: this.baseUrl });
    const [embedding] = await this.embed(text);
    return embedding;
  }

  override async generateQueryEmbedding(query: string): Promise<number[]> {
    const instruction = process.env.OLLAMA_QUERY_INSTRUCTION;
    // Default prompt format of qwen3-embedding; set OLLAMA_QUERY_INSTRUCTION="" to disable
    const task =
      instruction !== undefined
        ? instruction
        : 'Given a question or search terms, retrieve the knowledge graph entries that answer or match it';
    const text = task ? `Instruct: ${task}\nQuery: ${query}` : query;
    logger.debug('Generating query embedding (Ollama)', { query: query.substring(0, 50), instruction: !!task });
    const [embedding] = await this.embed(text);
    return embedding;
  }

  override async generateEmbeddings(texts: string[]): Promise<number[][]> {
    return this.embed(texts);
  }

  override getModelInfo(): EmbeddingModelInfo {
    return { name: this.model, dimensions: this.dimensions, version: 'ollama' };
  }

  override getProviderInfo() {
    return { provider: 'ollama', model: this.model, dimensions: this.dimensions };
  }

  private _normalizeVector(vector: number[]): void {
    let magnitude = 0;
    for (const v of vector) magnitude += v * v;
    magnitude = Math.sqrt(magnitude);
    if (magnitude > 0) {
      for (let i = 0; i < vector.length; i++) vector[i] /= magnitude;
    } else {
      vector[0] = 1;
    }
  }
}
