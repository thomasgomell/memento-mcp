import type { StorageProvider, SearchOptions } from '../StorageProvider.js';
import type { KnowledgeGraph, Entity } from '../../KnowledgeGraphManager.js';
import type { Relation } from '../../types/relation.js';
import type { EntityEmbedding, SemanticSearchOptions } from '../../types/entity-embedding.js';
import { v4 as uuidv4 } from 'uuid';
import { Neo4jConnectionManager } from './Neo4jConnectionManager.js';
import { DEFAULT_NEO4J_CONFIG, type Neo4jConfig } from './Neo4jConfig.js';
import { Neo4jSchemaManager } from './Neo4jSchemaManager.js';
import { logger } from '../../utils/logger.js';
import neo4j from 'neo4j-driver';
import { Neo4jVectorStore } from './Neo4jVectorStore.js';
import { EmbeddingServiceFactory } from '../../embeddings/EmbeddingServiceFactory.js';
import { buildEntityEmbeddingText } from '../../embeddings/entityText.js';
import { findDuplicateNames } from './duplicates.js';
import { Neo4jMaintenance } from './Neo4jMaintenance.js';
import type { EmbeddingService } from '../../embeddings/EmbeddingService.js';

/**
 * Configuration options for Neo4j storage provider
 */
export interface Neo4jStorageProviderOptions {
  /**
   * Neo4j connection configuration
   */
  config?: Partial<Neo4jConfig>;

  /**
   * Pre-configured connection manager (optional)
   */
  connectionManager?: Neo4jConnectionManager;

  /**
   * Configuration for temporal confidence decay
   */
  decayConfig?: {
    /**
     * Whether confidence decay is enabled
     */
    enabled: boolean;

    /**
     * Number of days for confidence to decay by half (default: 30)
     */
    halfLifeDays?: number;

    /**
     * Minimum confidence threshold below which confidence won't decay (default: 0.1)
     */
    minConfidence?: number;
  };
}

/**
 * Extended Entity interface with additional properties needed for Neo4j
 */
interface ExtendedEntity extends Entity {
  id?: string;
  version?: number;
  createdAt?: number;
  updatedAt?: number;
  validFrom?: number;
  validTo?: number | null;
  changedBy?: string | null;
}

/**
 * Extended Relation interface with additional properties needed for Neo4j
 * Note: This doesn't extend Relation to avoid type conflicts with strength/confidence
 */
interface ExtendedRelation {
  id?: string;
  from: string;
  to: string;
  relationType: string;
  version?: number;
  createdAt?: number;
  updatedAt?: number;
  validFrom?: number;
  validTo?: number | null;
  changedBy?: string | null;
  strength?: number | null | undefined;
  confidence?: number | null | undefined;
  metadata?: Record<string, unknown> | null;
}

// These interfaces are used for documentation purposes to understand the Neo4j data model

/**
 * Extended SemanticSearchOptions with additional properties needed for Neo4j
 */
interface Neo4jSemanticSearchOptions extends SemanticSearchOptions {
  queryVector?: number[];
}

/**
 * Knowledge graph with optional diagnostics
 */
interface KnowledgeGraphWithDiagnostics extends KnowledgeGraph {
  diagnostics?: Record<string, unknown>;
}

/**
 * A storage provider that uses Neo4j to store the knowledge graph
 */
export class Neo4jStorageProvider implements StorageProvider {
  private connectionManager: Neo4jConnectionManager;
  private schemaManager: Neo4jSchemaManager;
  private readonly config: Neo4jConfig;
  private readonly decayConfig: {
    enabled: boolean;
    halfLifeDays: number;
    minConfidence: number;
  };
  private vectorStore: Neo4jVectorStore;
  private embeddingService: EmbeddingService | null = null;
  /** Volltext-Index fuer search_nodes (nur mit MEMENTO_FULLTEXT_SEARCH=true) */
  private fulltextState: 'unknown' | 'ready' | 'unavailable' = 'unknown';
  private static readonly FULLTEXT_INDEX = 'entity_fulltext';
  /** Woerter ohne Suchwert fuer den Stichwortteil der Hybridsuche (deutsch/englisch). */
  private static readonly STOPWORDS = new Set(
    (
      'der die das den dem des ein eine einen einem einer eines und oder aber auch auf aus bei bis ' +
      'fuer für mit nach von vor zu zum zur im in am an ist sind war waren wird werden wurde hat haben ' +
      'hatte ich du er sie es wir ihr mein meine dein sein ihre unser wer wie was wann wo warum welche ' +
      'welcher welches gibt noch nicht kein keine nur schon sehr mehr als dass ob wenn dann denn doch ' +
      'mal man sich alle alles kann koennen können soll sollte muss the and for with from what when where ' +
      'who which how are was were has have this that'
    ).split(/\s+/)
  );

  /**
   * Stichwortteil der Hybridsuche: jedes relevante Wort (ODER) als Teilwort in Name, Typ oder
   * Beobachtungen. Score = Anteil der gefundenen Woerter, Treffer im Namen zaehlen staerker.
   */
  private async keywordScores(
    query: string,
    entityTypes: string[] | undefined,
    k: number
  ): Promise<Map<string, number>> {
    const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const words = Array.from(
      new Set(
        String(query)
          .toLowerCase()
          .split(/[^\p{L}\p{N}]+/u)
          .filter((w) => w.length >= 3 && !Neo4jStorageProvider.STOPWORDS.has(w))
      )
    ).slice(0, 8);
    const scores = new Map<string, number>();
    if (words.length === 0) return scores;
    const parameters: Record<string, unknown> = { k: neo4j.int(k), n: words.length };
    const any: string[] = [];
    const inName: string[] = [];
    words.forEach((w, i) => {
      parameters[`w${i}`] = `(?i).*${esc(w)}.*`;
      any.push(
        `(CASE WHEN e.name =~ $w${i} OR e.entityType =~ $w${i} OR e.observations =~ $w${i} THEN 1 ELSE 0 END)`
      );
      inName.push(`(CASE WHEN e.name =~ $w${i} THEN 1 ELSE 0 END)`);
    });
    let typeFilter = '';
    if (entityTypes && entityTypes.length > 0) {
      typeFilter = 'AND e.entityType IN $entityTypes';
      parameters.entityTypes = entityTypes;
    }
    const result = await this.connectionManager.executeQuery(
      `
      MATCH (e:Entity)
      WHERE e.validTo IS NULL ${typeFilter}
      WITH e, ${any.join(' + ')} AS hits, ${inName.join(' + ')} AS nameHits
      WHERE hits > 0
      RETURN e.name AS name, (toFloat(hits) + 0.5 * nameHits) / (1.5 * $n) AS kw
      ORDER BY kw DESC
      LIMIT $k
      `,
      parameters
    );
    for (const r of result.records) {
      scores.set(r.get('name') as string, Number(r.get('kw')));
    }
    return scores;
  }

  /**
   * Echte Hybridsuche: Vektor- und Stichworttreffer werden per gewichteter Reciprocal Rank Fusion
   * zusammengefuehrt (semanticWeight = Anteil der Vektorsuche, Standard 0.6). Jede Entitaet traegt
   * score (kombiniert, 0..1), vectorScore, keywordScore und matchedBy.
   */
  private async hybridSemanticSearch(
    query: string,
    options: SearchOptions & Neo4jSemanticSearchOptions
  ): Promise<KnowledgeGraphWithDiagnostics> {
    const limit = Math.max(1, Math.floor(options.limit || 10));
    const k = Neo4jStorageProvider.vectorK(limit);
    const w = Math.min(1, Math.max(0, options.semanticWeight ?? 0.6));

    const vectorScores = new Map<string, number>();
    try {
      const vec = await this.semanticSearch(query, { ...options, hybridSearch: false, limit: k });
      for (const e of vec.entities as Array<{ name: string; score?: number }>) {
        if (typeof e.score === 'number') vectorScores.set(e.name, e.score);
      }
    } catch (error) {
      logger.warn('Hybridsuche: Vektorteil fehlgeschlagen, nur Stichworte', error);
    }
    let keyword = new Map<string, number>();
    try {
      keyword = await this.keywordScores(query, options.entityTypes, k);
    } catch (error) {
      logger.warn('Hybridsuche: Stichwortteil fehlgeschlagen, nur Vektor', error);
    }

    const rank = (m: Map<string, number>) =>
      new Map(
        Array.from(m.entries())
          .sort((a, b) => b[1] - a[1])
          .map(([n], i) => [n, i + 1] as [string, number])
      );
    const rv = rank(vectorScores);
    const rk = rank(keyword);
    const RRF = 60;
    const fused = new Map<string, number>();
    for (const n of new Set([...rv.keys(), ...rk.keys()])) {
      const a = rv.has(n) ? w / (RRF + rv.get(n)!) : 0;
      const b = rk.has(n) ? (1 - w) / (RRF + rk.get(n)!) : 0;
      fused.set(n, (a + b) * (RRF + 1)); // 1.0 = Platz 1 in beiden Listen
    }
    const top = Array.from(fused.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit);
    if (top.length === 0) return { entities: [], relations: [] };

    const graph = await this.openNodes(top.map(([n]) => n));
    const round = (x: number | undefined) => (x === undefined ? undefined : Math.round(x * 10000) / 10000);
    const entities = graph.entities
      .map((e) => ({
        ...e,
        score: round(fused.get(e.name)),
        vectorScore: round(vectorScores.get(e.name)),
        keywordScore: round(keyword.get(e.name)),
        matchedBy: [
          ...(vectorScores.has(e.name) ? ['semantisch'] : []),
          ...(keyword.has(e.name) ? ['stichwort'] : []),
        ],
      }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    return { ...graph, entities: entities as KnowledgeGraph['entities'] };
  }

  /**
   * Sortiert die Entitaeten eines Ergebnisses nach dem Score der Vektorsuche (absteigend)
   * und gibt den Score je Entitaet mit aus (Feld "score").
   */
  static rankByScore(graph: KnowledgeGraph, scores: Map<string, number>): KnowledgeGraph {
    const entities = graph.entities
      .map((e) => ({ ...e, score: scores.get(e.name) }))
      .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    return { ...graph, entities: entities as KnowledgeGraph['entities'] };
  }

  /** Kandidatenzahl fuer die Vektorsuche: mindestens 4-fach bzw. 40, hoechstens 500. */
  static vectorK(limit: number): number {
    const l = Math.max(1, Math.floor(limit));
    return Math.min(500, Math.max(l * 4, 40));
  }

  /**
   * Create a new Neo4jStorageProvider
   * @param options Configuration options
   */
  constructor(options?: Neo4jStorageProviderOptions) {
    // Set up configuration
    this.config = {
      ...DEFAULT_NEO4J_CONFIG,
      ...(options?.config || {}),
    };

    // Configure decay settings
    this.decayConfig = {
      enabled: options?.decayConfig?.enabled ?? true,
      halfLifeDays: options?.decayConfig?.halfLifeDays ?? 30,
      minConfidence: options?.decayConfig?.minConfidence ?? 0.1,
    };

    // Set up connection manager
    this.connectionManager = options?.connectionManager || new Neo4jConnectionManager(this.config);

    // Set up schema manager
    this.schemaManager = new Neo4jSchemaManager(this.connectionManager, this.config, false);

    // Set up vector store
    this.vectorStore = new Neo4jVectorStore({
      connectionManager: this.connectionManager,
      indexName: this.config.vectorIndexName,
      dimensions: 1536,
      similarityFunction: 'cosine',
      entityNodeLabel: 'Entity',
    });

    logger.debug('Neo4jStorageProvider: Initializing embedding service');
    try {
      // Set up embedding service
      this.embeddingService = EmbeddingServiceFactory.createFromEnvironment();
      logger.debug('Neo4jStorageProvider: Embedding service initialized successfully', {
        provider: this.embeddingService.getProviderInfo().provider,
        model: this.embeddingService.getProviderInfo().model,
        dimensions: this.embeddingService.getProviderInfo().dimensions,
      });
    } catch (error) {
      logger.error('Neo4jStorageProvider: Failed to initialize embedding service', error);
    }

    // Initialize the schema and vector store
    this.initializeSchema().catch((err) => {
      logger.error('Failed to initialize Neo4j schema', err);
    });
  }

  /**
   * Get the connection manager (primarily for testing)
   */
  getConnectionManager(): Neo4jConnectionManager {
    return this.connectionManager;
  }

  /**
   * Initialize Neo4j schema
   */
  private async initializeSchema(): Promise<void> {
    try {
      await this.schemaManager.initializeSchema(false);
      logger.info('Neo4j schema initialized successfully');

      // Initialize vector store after schema is ready
      try {
        await this.vectorStore.initialize();
        logger.info('Neo4j vector store initialized successfully');
      } catch (vectorError) {
        logger.error('Failed to initialize Neo4j vector store', vectorError);
        // Continue even if vector store initialization fails
      }
    } catch (schemaError) {
      logger.error('Failed to initialize Neo4j schema', schemaError);
      throw schemaError;
    }
  }

  /**
   * Close Neo4j connections
   */
  async close(): Promise<void> {
    try {
      await this.connectionManager.close();
      logger.debug('Neo4j connections closed');
    } catch (error) {
      logger.error('Error closing Neo4j connections', error);
    }
  }

  /**
   * Convert a Neo4j node to an entity object
   * @param node Neo4j node properties
   * @returns Entity object
   */
  private nodeToEntity(node: Record<string, unknown>): ExtendedEntity {
    const observations =
      typeof node.observations === 'string' ? JSON.parse(node.observations as string) : [];

    return {
      name: node.name as string,
      entityType: node.entityType as string,
      observations,
      id: node.id as string | undefined,
      version: node.version as number | undefined,
      createdAt: node.createdAt as number | undefined,
      updatedAt: node.updatedAt as number | undefined,
      validFrom: node.validFrom as number | undefined,
      validTo: node.validTo as number | null | undefined,
      changedBy: node.changedBy as string | null | undefined,
    };
  }

  /**
   * Parse a Neo4j relationship into a relation object
   * @param rel Relationship properties
   * @param fromNode From node name
   * @param toNode To node name
   * @returns Relation object
   */
  /**
   * Parse a Neo4j relationship into a relation object
   * @param rel Relationship properties
   * @param fromNode From node name
   * @param toNode To node name
   * @returns Relation object
   */
  private relationshipToRelation(
    rel: Record<string, unknown>,
    fromNode: string,
    toNode: string
  ): Relation {
    // Extract timestamps from the Neo4j relation for metadata
    const now = Date.now();
    const createdAt = (rel.createdAt as number) || now;
    const updatedAt = (rel.updatedAt as number) || now;

    // Create metadata with required fields
    const metadata = {
      createdAt,
      updatedAt,
    };

    // Try to merge any additional metadata from the relation
    if (typeof rel.metadata === 'string' && rel.metadata) {
      try {
        const parsedMetadata = JSON.parse(rel.metadata as string);
        Object.assign(metadata, parsedMetadata);
      } catch {
        logger.warn(`Failed to parse metadata for relation from ${fromNode} to ${toNode}`);
      }
    }

    // Create a standard Relation object with proper type handling
    return {
      from: fromNode,
      to: toNode,
      relationType: rel.relationType as string,
      // Convert null to undefined for compatibility with Relation interface
      strength: (rel.strength as number | null) === null ? undefined : (rel.strength as number),
      confidence:
        (rel.confidence as number | null) === null ? undefined : (rel.confidence as number),
      metadata,
    };
  }

  /**
   * Load the complete knowledge graph from Neo4j
   */
  async loadGraph(): Promise<KnowledgeGraph> {
    try {
      const startTime = Date.now();

      // Load entities query
      const entityQuery = `
        MATCH (e:Entity)
        WHERE e.validTo IS NULL
        RETURN e
      `;

      // Execute query to get all current entities
      const entityResult = await this.connectionManager.executeQuery(entityQuery, {});

      // Process entity results
      const entities = entityResult.records.map((record) => {
        const node = record.get('e').properties;
        return this.nodeToEntity(node);
      });

      // Load relations query
      const relationQuery = `
        MATCH (from:Entity)-[r:RELATES_TO]->(to:Entity)
        WHERE r.validTo IS NULL AND from.validTo IS NULL AND to.validTo IS NULL
        RETURN from.name AS fromName, to.name AS toName, r
      `;

      // Execute query to get all current relations
      const relationResult = await this.connectionManager.executeQuery(relationQuery, {});

      // Process relation results
      const relations = relationResult.records.map((record) => {
        const fromName = record.get('fromName');
        const toName = record.get('toName');
        const rel = record.get('r').properties;

        return this.relationshipToRelation(rel, fromName, toName);
      });

      const timeTaken = Date.now() - startTime;

      // Return the complete graph
      return {
        entities,
        relations,
        total: entities.length,
        timeTaken,
      };
    } catch (error) {
      logger.error('Error loading graph from Neo4j', error);
      throw error;
    }
  }

  /**
   * Save a complete knowledge graph to Neo4j (warning: this will overwrite existing data)
   * @param graph The knowledge graph to save
   */
  async saveGraph(graph: KnowledgeGraph): Promise<void> {
    try {
      // Start a new session
      const session = await this.connectionManager.getSession();

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          // Delete all existing data
          await txc.run('MATCH (n) DETACH DELETE n', {});

          // Process entities
          for (const entity of graph.entities) {
            const extendedEntity = entity as ExtendedEntity;
            const params = {
              id: extendedEntity.id || uuidv4(),
              name: entity.name,
              entityType: entity.entityType,
              observations: JSON.stringify(entity.observations || []),
              version: extendedEntity.version || 1,
              createdAt: extendedEntity.createdAt || Date.now(),
              updatedAt: extendedEntity.updatedAt || Date.now(),
              validFrom: extendedEntity.validFrom || Date.now(),
              validTo: extendedEntity.validTo || null,
              changedBy: extendedEntity.changedBy || null,
            };

            // Create entity
            await txc.run(
              `
              CREATE (e:Entity {
                id: $id,
                name: $name,
                entityType: $entityType,
                observations: $observations,
                version: $version,
                createdAt: $createdAt,
                updatedAt: $updatedAt,
                validFrom: $validFrom,
                validTo: $validTo,
                changedBy: $changedBy
              })
            `,
              params
            );
          }

          // Process relations
          for (const relation of graph.relations) {
            const extendedRelation = relation as ExtendedRelation;
            const params = {
              id: extendedRelation.id || uuidv4(),
              fromName: relation.from,
              toName: relation.to,
              relationType: relation.relationType,
              strength: relation.strength || null,
              confidence: relation.confidence || null,
              metadata: relation.metadata ? JSON.stringify(relation.metadata) : null,
              version: extendedRelation.version || 1,
              createdAt: extendedRelation.createdAt || Date.now(),
              updatedAt: extendedRelation.updatedAt || Date.now(),
              validFrom: extendedRelation.validFrom || Date.now(),
              validTo: extendedRelation.validTo || null,
              changedBy: extendedRelation.changedBy || null,
            };

            // Create relation
            await txc.run(
              `
              MATCH (from:Entity {name: $fromName}) WHERE from.validTo IS NULL
              MATCH (to:Entity {name: $toName}) WHERE to.validTo IS NULL
              CREATE (from)-[r:RELATES_TO {
                id: $id,
                relationType: $relationType,
                strength: $strength,
                confidence: $confidence,
                metadata: $metadata,
                version: $version,
                createdAt: $createdAt,
                updatedAt: $updatedAt,
                validFrom: $validFrom,
                validTo: $validTo,
                changedBy: $changedBy
              }]->(to)
            `,
              params
            );
          }

          // Commit transaction
          await txc.commit();
          logger.info(
            `Saved graph with ${graph.entities.length} entities and ${graph.relations.length} relations to Neo4j`
          );
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error('Error saving graph to Neo4j', error);
      throw error;
    }
  }

  /**
   * Volltextsuche aktiv? Opt-in per Umgebungsvariable, damit andere Datenbanken
   * (z. B. Neo4j fuer aikux) unveraendert beim Regex-Scan bleiben.
   */
  private fulltextEnabled(): boolean {
    return process.env.MEMENTO_FULLTEXT_SEARCH === 'true' && this.fulltextState !== 'unavailable';
  }

  /** Legt den Volltext-Index einmalig an; bei Fehler wird dauerhaft auf Regex zurueckgefallen. */
  private async ensureFulltextIndex(): Promise<boolean> {
    if (this.fulltextState === 'ready') return true;
    if (this.fulltextState === 'unavailable') return false;
    try {
      await this.connectionManager.executeQuery(
        `CREATE FULLTEXT INDEX ${Neo4jStorageProvider.FULLTEXT_INDEX} IF NOT EXISTS
         FOR (e:Entity) ON EACH [e.name, e.entityType, e.observations]`,
        {}
      );
      this.fulltextState = 'ready';
      logger.info('Volltext-Index fuer search_nodes bereit');
      return true;
    } catch (error) {
      this.fulltextState = 'unavailable';
      logger.error('Volltext-Index nicht verfuegbar, search_nodes nutzt Regex-Scan', error);
      return false;
    }
  }

  /**
   * Baut die Volltext-Abfrage: jedes Suchwort wird in Buchstaben-/Ziffernfolgen zerlegt,
   * jede Folge als exakter Begriff und als Praefix (Begriff*). Die Begriffe sind ODER-verknuepft;
   * die UND-Bedingung (jedes Wort muss vorkommen) prueft danach der bisherige Regex-Filter
   * auf der kleinen Kandidatenmenge.
   */
  private buildFulltextQuery(words: string[]): string | null {
    const terms = new Set<string>();
    for (const w of words) {
      for (const t of w.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
        if (!t) continue;
        terms.add(t);
        terms.add(`${t}*`);
      }
    }
    return terms.size > 0 ? Array.from(terms).join(' ') : null;
  }

  /**
   * Search for nodes in the graph that match the query
   * @param query The search query string
   * @param options Optional search parameters
   */
  async searchNodes(query: string, options: SearchOptions = {}): Promise<KnowledgeGraph> {
    try {
      const startTime = Date.now();

      // Prepare search parameters
      const rawLimit = options.limit || 100;
      // Split the query into words; every word must occur (in name, type or observations).
      // Regex special characters are escaped so that e.g. "Hauptstr." or "(DG)" work.
      const words = String(query)
        .split(/[\s,;]+/)
        .map((w) => w.trim())
        .filter((w) => w.length > 0)
        .slice(0, 8);
      const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const parameters: Record<string, unknown> = {
        limit: neo4j.int(Math.floor(rawLimit) + 1),
      };
      const wordConditions = (words.length > 0 ? words : [String(query)]).map((w, i) => {
        parameters[`w${i}`] = `(?i).*${esc(w)}.*`;
        return `(e.name =~ $w${i} OR e.entityType =~ $w${i} OR e.observations =~ $w${i})`;
      });

      // Add entity type filter if provided
      let entityTypeFilter = '';
      if (options.entityTypes && options.entityTypes.length > 0) {
        entityTypeFilter = 'AND e.entityType IN $entityTypes';
        parameters.entityTypes = options.entityTypes;
      }

      // Build the search query (Regex-Scan ueber alle Entitaeten)
      const searchQuery = `
        MATCH (e:Entity)
        WHERE ${wordConditions.join(' AND ')}
        ${entityTypeFilter}
        AND e.validTo IS NULL
        RETURN e
        LIMIT $limit
      `;

      // Execute the search: zuerst Volltext-Index (Kandidaten nach Relevanz), Regex-Filter
      // fuer die UND-Bedingung. Kein Treffer oder Fehler -> bisheriger Regex-Scan.
      let result: Awaited<ReturnType<typeof this.connectionManager.executeQuery>> | null = null;
      const ftQuery = this.fulltextEnabled() ? this.buildFulltextQuery(words) : null;
      if (ftQuery && (await this.ensureFulltextIndex())) {
        try {
          const ftResult = await this.connectionManager.executeQuery(
            `
            CALL db.index.fulltext.queryNodes('${Neo4jStorageProvider.FULLTEXT_INDEX}', $ftQuery, {limit: 1000})
            YIELD node AS e, score
            WHERE ${wordConditions.join(' AND ')}
            ${entityTypeFilter}
            AND e.validTo IS NULL
            RETURN e
            ORDER BY score DESC
            LIMIT $limit
            `,
            { ...parameters, ftQuery }
          );
          if (ftResult.records.length > 0) {
            result = ftResult;
          }
        } catch (ftError) {
          logger.warn('Volltextsuche fehlgeschlagen, nutze Regex-Scan', ftError);
        }
      }
      if (!result) {
        result = await this.connectionManager.executeQuery(searchQuery, parameters);
      }

      // Process entity results
      let entities = result.records.map((record) => {
        const node = record.get('e').properties;
        return this.nodeToEntity(node);
      });
      const truncated = entities.length > Math.floor(rawLimit);
      if (truncated) {
        entities = entities.slice(0, Math.floor(rawLimit));
      }

      // Get relations between found entities
      const entityNames = entities.map((e) => e.name);
      if (entityNames.length > 0) {
        const relationsQuery = `
          MATCH (from:Entity)-[r:RELATES_TO]->(to:Entity)
          WHERE from.name IN $entityNames
          AND to.name IN $entityNames
          AND r.validTo IS NULL AND from.validTo IS NULL AND to.validTo IS NULL
          RETURN from.name AS fromName, to.name AS toName, r
        `;

        const relationsResult = await this.connectionManager.executeQuery(relationsQuery, {
          entityNames,
        });

        // Process relation results
        const relations = relationsResult.records.map((record) => {
          const fromName = record.get('fromName');
          const toName = record.get('toName');
          const rel = record.get('r').properties;

          return this.relationshipToRelation(rel, fromName, toName);
        });

        const timeTaken = Date.now() - startTime;

        // Return the search results as a graph
        return {
          entities,
          relations,
          total: entities.length,
          truncated,
          timeTaken,
        };
      }

      const timeTaken = Date.now() - startTime;

      // Return just the entities if no relations
      return {
        entities,
        relations: [],
        total: entities.length,
        truncated,
        timeTaken,
      };
    } catch (error) {
      logger.error('Error searching nodes in Neo4j', error);
      throw error;
    }
  }

  /**
   * Open specific nodes by their exact names
   * @param names Array of node names to open
   */
  async openNodes(names: string[]): Promise<KnowledgeGraph> {
    try {
      const startTime = Date.now();

      if (!names || names.length === 0) {
        return { entities: [], relations: [] };
      }

      // Query for entities by name
      const entityQuery = `
        MATCH (e:Entity)
        WHERE e.name IN $names
        AND e.validTo IS NULL
        RETURN e
      `;

      // Execute query to get entities
      const entityResult = await this.connectionManager.executeQuery(entityQuery, { names });

      // Process entity results
      const entities = entityResult.records.map((record) => {
        const node = record.get('e').properties;
        return this.nodeToEntity(node);
      });

      // Get relations between the specified entities
      const relationsQuery = `
        MATCH (from:Entity)-[r:RELATES_TO]->(to:Entity)
        WHERE from.name IN $names
        AND to.name IN $names
        AND r.validTo IS NULL AND from.validTo IS NULL AND to.validTo IS NULL
        RETURN from.name AS fromName, to.name AS toName, r
      `;

      // Execute query to get relations
      const relationsResult = await this.connectionManager.executeQuery(relationsQuery, { names });

      // Process relation results
      const relations = relationsResult.records.map((record) => {
        const fromName = record.get('fromName');
        const toName = record.get('toName');
        const rel = record.get('r').properties;

        return this.relationshipToRelation(rel, fromName, toName);
      });

      const timeTaken = Date.now() - startTime;

      // Return the entities and their relations
      return {
        entities,
        relations,
        total: entities.length,
        timeTaken,
      };
    } catch (error) {
      logger.error('Error opening nodes in Neo4j', error);
      throw error;
    }
  }

  /**
   * Finds existing current entities that probably describe the same thing as `name`.
   * Rules: names in the form "Surname, Firstname" match on the surname; other names
   * match when at least 80% of their significant words (incl. numbers) are shared.
   */
  /** Maintenance operations (maintenance_report / maintenance_fix / merge_entities) */
  getMaintenance(): Neo4jMaintenance {
    return new Neo4jMaintenance(this.connectionManager, this.embeddingService);
  }

  async findPossibleDuplicates(name: string): Promise<{ name: string; entityType: string }[]> {
    const result = await this.connectionManager.executeQuery(
      'MATCH (e:Entity) WHERE e.validTo IS NULL RETURN e.name AS name, e.entityType AS entityType',
      {}
    );
    return findDuplicateNames(
      name,
      result.records.map((r) => ({ name: r.get('name'), entityType: r.get('entityType') }))
    );
  }

  /**
   * Create new entities in the knowledge graph
   * @param entities Array of entities to create
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async createEntities(entities: any[]): Promise<any[]> {
    try {
      if (!entities || entities.length === 0) {
        return [];
      }

      // Duplicate protection: refuse to create an entity that probably already exists
      // under a different name, unless explicitly allowed (allowDuplicate: true).
      const conflicts: string[] = [];
      for (const entity of entities) {
        if (entity.allowDuplicate === true) continue;
        const dups = await this.findPossibleDuplicates(entity.name);
        if (dups.length > 0) {
          conflicts.push(
            `"${entity.name}" -> moegliche Duplikate: ${dups
              .map((d) => `"${d.name}" (${d.entityType})`)
              .join(', ')}`
          );
        }
      }
      if (conflicts.length > 0) {
        throw new Error(
          `DUPLIKAT-SCHUTZ: Nichts angelegt. ${conflicts.join('; ')}. ` +
            'Bestehende Entitaet mit add_observations ergaenzen oder, wenn es wirklich eine andere ist, ' +
            'mit allowDuplicate: true anlegen.'
        );
      }

      const session = await this.connectionManager.getSession();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const createdEntities: any[] = [];

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          for (const entity of entities) {
            // Generate temporal and identity metadata
            const now = Date.now();
            const entityId = uuidv4();

            // Add debug log for embedding generation attempts
            logger.debug(
              `Neo4jStorageProvider: Processing embeddings for entity "${entity.name}"`,
              {
                entityType: entity.entityType,
                hasEmbeddingService: !!this.embeddingService,
              }
            );

            // Generate embedding if embedding service is available
            let embedding = null;
            if (this.embeddingService) {
              try {
                // Prepare text for embedding
                const text = buildEntityEmbeddingText(
                  entity.name,
                  entity.entityType,
                  entity.observations || []
                );

                // Generate embedding using the instance's embedding service
                embedding = await this.embeddingService.generateEmbedding(text);
                logger.info(`Generated embedding for entity: ${entity.name}`);
              } catch (error) {
                logger.error(`Failed to generate embedding for entity: ${entity.name}`, error);
                // Continue without embedding if generation fails
              }
            } else {
              logger.warn(
                `Neo4jStorageProvider: Skipping embedding for entity "${entity.name}" - No embedding service available`
              );
            }

            // Create entity with parameters
            const params = {
              id: entityId,
              name: entity.name,
              entityType: entity.entityType,
              observations: JSON.stringify(entity.observations || []),
              version: 1,
              createdAt: entity.createdAt || now,
              updatedAt: entity.updatedAt || now,
              validFrom: entity.validFrom || now,
              validTo: null,
              changedBy: entity.changedBy || null,
              embedding: embedding, // Add embedding directly to entity
            };

            // Create entity query
            const createQuery = `
              CREATE (e:Entity {
                id: $id,
                name: $name,
                entityType: $entityType,
                observations: $observations,
                version: $version,
                createdAt: $createdAt,
                updatedAt: $updatedAt,
                validFrom: $validFrom,
                validTo: $validTo,
                changedBy: $changedBy,
                embedding: $embedding
              })
              RETURN e
            `;

            // Execute query
            const result = await txc.run(createQuery, params);

            // Get created entity from result
            if (result.records.length > 0) {
              const node = result.records[0].get('e').properties;
              const createdEntity = this.nodeToEntity(node);
              createdEntities.push(createdEntity);
              logger.info(`Created entity with embedding: ${entity.name}`);
            }
          }

          // Commit transaction
          await txc.commit();

          return createdEntities;
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error('Error creating entities in Neo4j', error);
      throw error;
    }
  }

  /**
   * Create new relations between entities
   * @param relations Array of relations to create
   */
  async createRelations(relations: Relation[]): Promise<Relation[]> {
    try {
      if (!relations || relations.length === 0) {
        return [];
      }

      const session = await this.connectionManager.getSession();
      const createdRelations: Relation[] = [];

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          for (const relation of relations) {
            // Generate temporal and identity metadata
            const now = Date.now();
            const relationId = uuidv4();

            // Check if entities exist
            const checkQuery = `
              MATCH (from:Entity {name: $fromName}) WHERE from.validTo IS NULL
              MATCH (to:Entity {name: $toName}) WHERE to.validTo IS NULL
              RETURN from, to
            `;

            const checkResult = await txc.run(checkQuery, {
              fromName: relation.from,
              toName: relation.to,
            });

            // If either entity doesn't exist, skip this relation
            if (checkResult.records.length === 0) {
              logger.warn(
                `Skipping relation creation: One or both entities not found (${relation.from} -> ${relation.to})`
              );
              continue;
            }

            // Create relation with parameters
            const extendedRelation = relation as ExtendedRelation;
            const params = {
              id: relationId,
              fromName: relation.from,
              toName: relation.to,
              relationType: relation.relationType,
              strength: relation.strength || null,
              confidence: relation.confidence || null,
              metadata: relation.metadata ? JSON.stringify(relation.metadata) : null,
              version: 1,
              createdAt: extendedRelation.createdAt || now,
              updatedAt: extendedRelation.updatedAt || now,
              validFrom: extendedRelation.validFrom || now,
              validTo: null,
              changedBy: extendedRelation.changedBy || null,
            };

            // Create relation query
            const createQuery = `
              MATCH (from:Entity {name: $fromName}) WHERE from.validTo IS NULL
              MATCH (to:Entity {name: $toName}) WHERE to.validTo IS NULL
              CREATE (from)-[r:RELATES_TO {
                id: $id,
                relationType: $relationType,
                strength: $strength,
                confidence: $confidence,
                metadata: $metadata,
                version: $version,
                createdAt: $createdAt,
                updatedAt: $updatedAt,
                validFrom: $validFrom,
                validTo: $validTo,
                changedBy: $changedBy
              }]->(to)
              RETURN r, from, to
            `;

            // Execute query
            const result = await txc.run(createQuery, params);

            // Get created relation from result
            if (result.records.length > 0) {
              const record = result.records[0];
              const rel = record.get('r').properties;
              const fromNode = record.get('from').properties;
              const toNode = record.get('to').properties;

              const createdRelation = this.relationshipToRelation(rel, fromNode.name, toNode.name);

              createdRelations.push(createdRelation);
            }
          }

          // Commit transaction
          await txc.commit();

          return createdRelations;
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error('Error creating relations in Neo4j', error);
      throw error;
    }
  }

  /**
   * Add observations to entities
   * @param observations Array of objects with entity name and observation contents
   */
  async addObservations(
    observations: { entityName: string; contents: string[] }[]
  ): Promise<{ entityName: string; addedObservations: string[] }[]> {
    try {
      if (!observations || observations.length === 0) {
        return [];
      }

      const session = await this.connectionManager.getSession();
      const results: { entityName: string; addedObservations: string[] }[] = [];

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          for (const obs of observations) {
            if (!obs.entityName || !obs.contents || obs.contents.length === 0) {
              continue;
            }

            // Step 1: Get the current entity and its relationships
            const getQuery = `
              MATCH (e:Entity {name: $name})
              WHERE e.validTo IS NULL
              OPTIONAL MATCH (e)-[r:RELATES_TO]->(to:Entity)
              WHERE r.validTo IS NULL
              OPTIONAL MATCH (from:Entity)-[r2:RELATES_TO]->(e)
              WHERE r2.validTo IS NULL
              RETURN e, collect(DISTINCT {rel: r, to: to}) as outgoing,
                        collect(DISTINCT {rel: r2, from: from}) as incoming
            `;

            const getResult = await txc.run(getQuery, { name: obs.entityName });

            if (getResult.records.length === 0) {
              logger.warn(`Entity not found: ${obs.entityName}`);
              continue;
            }

            // Get entity properties
            const currentNode = getResult.records[0].get('e').properties;
            const currentObservations = JSON.parse(currentNode.observations || '[]');
            const outgoingRels = getResult.records[0].get('outgoing');
            const incomingRels = getResult.records[0].get('incoming');

            // Step 2: Create a new version of the entity with updated observations
            const now = Date.now();
            const newVersion = (currentNode.version || 0) + 1;
            const newEntityId = uuidv4();

            // Filter out duplicates
            const newObservations = obs.contents.filter(
              (content) => !currentObservations.includes(content)
            );

            // Skip if no new observations
            if (newObservations.length === 0) {
              results.push({
                entityName: obs.entityName,
                addedObservations: [],
              });
              continue;
            }

            // Combine observations
            const allObservations = [...currentObservations, ...newObservations];

            // Generate embedding if embedding service is available
            let embedding: number[] | null = null;
            if (this.embeddingService) {
              try {
                // Prepare text for embedding
                const text = buildEntityEmbeddingText(
                  currentNode.name,
                  currentNode.entityType,
                  allObservations
                );

                // Generate embedding using the instance's embedding service
                embedding = await this.embeddingService.generateEmbedding(text);
                logger.info(`Generated embedding for entity: ${obs.entityName}`);
              } catch (error) {
                logger.error(`Failed to generate embedding for entity: ${obs.entityName}`, error);
                // Continue without embedding if generation fails
              }
            } else {
              logger.warn(
                `Neo4jStorageProvider: Skipping embedding for entity "${obs.entityName}" - No embedding service available`
              );
            }

            // Step 3: Mark the old entity and its relationships as invalid
            const invalidateQuery = `
              MATCH (e:Entity {id: $id})
              SET e.validTo = $now, e.embedding = null
              WITH e
              OPTIONAL MATCH (e)-[r:RELATES_TO]->()
              WHERE r.validTo IS NULL
              SET r.validTo = $now
              WITH e
              OPTIONAL MATCH ()-[r2:RELATES_TO]->(e)
              WHERE r2.validTo IS NULL
              SET r2.validTo = $now
            `;

            await txc.run(invalidateQuery, {
              id: currentNode.id,
              now,
            });

            // Step 4: Create the new version
            const createQuery = `
              CREATE (e:Entity {
                id: $id,
                name: $name,
                entityType: $entityType,
                observations: $observations,
                version: $version,
                createdAt: $createdAt,
                updatedAt: $now,
                validFrom: $now,
                validTo: null,
                changedBy: $changedBy,
                embedding: $embedding
              })
              RETURN e
            `;

            const createParams = {
              id: newEntityId,
              name: currentNode.name,
              entityType: currentNode.entityType,
              observations: JSON.stringify(allObservations),
              version: newVersion,
              createdAt: currentNode.createdAt,
              now,
              changedBy: null,
              embedding: embedding // Add embedding directly to entity
            };

            await txc.run(createQuery, createParams);

            // Step 5: Recreate relationships for the new version
            for (const outRel of outgoingRels) {
              if (!outRel.rel || !outRel.to) continue;

              const relProps = outRel.rel.properties;
              const newRelId = uuidv4();

              const createOutRelQuery = `
                MATCH (from:Entity {id: $fromId})
                MATCH (to:Entity {id: $toId})
                CREATE (from)-[r:RELATES_TO {
                  id: $id,
                  relationType: $relationType,
                  strength: $strength,
                  confidence: $confidence,
                  metadata: $metadata,
                  version: $version,
                  createdAt: $createdAt,
                  updatedAt: $now,
                  validFrom: $now,
                  validTo: null,
                  changedBy: $changedBy
                }]->(to)
              `;

              await txc.run(createOutRelQuery, {
                fromId: newEntityId,
                toId: outRel.to.properties.id,
                id: newRelId,
                relationType: relProps.relationType,
                strength: relProps.strength !== undefined ? relProps.strength : 0.9,
                confidence: relProps.confidence !== undefined ? relProps.confidence : 0.95,
                metadata: relProps.metadata || null,
                version: relProps.version || 1,
                createdAt: relProps.createdAt || Date.now(),
                now,
                changedBy: null,
              });
            }

            for (const inRel of incomingRels) {
              if (!inRel.rel || !inRel.from) continue;

              const relProps = inRel.rel.properties;
              const newRelId = uuidv4();

              const createInRelQuery = `
                MATCH (from:Entity {id: $fromId})
                MATCH (to:Entity {id: $toId})
                CREATE (from)-[r:RELATES_TO {
                  id: $id,
                  relationType: $relationType,
                  strength: $strength,
                  confidence: $confidence,
                  metadata: $metadata,
                  version: $version,
                  createdAt: $createdAt,
                  updatedAt: $now,
                  validFrom: $now,
                  validTo: null,
                  changedBy: $changedBy
                }]->(to)
              `;

              await txc.run(createInRelQuery, {
                fromId: inRel.from.properties.id,
                toId: newEntityId,
                id: newRelId,
                relationType: relProps.relationType,
                strength: relProps.strength !== undefined ? relProps.strength : 0.9,
                confidence: relProps.confidence !== undefined ? relProps.confidence : 0.95,
                metadata: relProps.metadata || null,
                version: relProps.version || 1,
                createdAt: relProps.createdAt || Date.now(),
                now,
                changedBy: null,
              });
            }

            // Step 6: Add result to return array
            results.push({
              entityName: obs.entityName,
              addedObservations: newObservations,
            });
          }

          // Commit transaction
          await txc.commit();

          return results;
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error('Error adding observations in Neo4j', error);
      throw error;
    }
  }

  /**
   * Delete entities and their relations
   * @param entityNames Array of entity names to delete
   */
  async deleteEntities(entityNames: string[]): Promise<void> {
    try {
      if (!entityNames || entityNames.length === 0) {
        return;
      }

      const session = await this.connectionManager.getSession();

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          if (process.env.MEMENTO_SOFT_DELETE === 'false') {
            // Legacy behaviour (hard delete) for databases shared with apps that do not filter validTo
            await txc.run('MATCH (e:Entity) WHERE e.name IN $names DETACH DELETE e', { names: entityNames });
            await txc.commit();
            return;
          }
          // Soft delete: close current versions and their relations, keep history
          const now = Date.now();
          await txc.run(
            `MATCH (e:Entity)-[r:RELATES_TO]->(:Entity)
             WHERE e.name IN $names AND e.validTo IS NULL AND r.validTo IS NULL
             SET r.validTo = $now`,
            { names: entityNames, now }
          );
          await txc.run(
            `MATCH (:Entity)-[r:RELATES_TO]->(e:Entity)
             WHERE e.name IN $names AND e.validTo IS NULL AND r.validTo IS NULL
             SET r.validTo = $now`,
            { names: entityNames, now }
          );
          await txc.run(
            `MATCH (e:Entity)
             WHERE e.name IN $names AND e.validTo IS NULL
             SET e.validTo = $now, e.embedding = null`,
            { names: entityNames, now }
          );

          // Commit transaction
          await txc.commit();
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error('Error deleting entities in Neo4j', error);
      throw error;
    }
  }

  /**
   * Delete observations from entities
   * @param deletions Array of objects with entity name and observations to delete
   */
  async deleteObservations(
    deletions: { entityName: string; observations: string[] }[]
  ): Promise<void> {
    try {
      if (!deletions || deletions.length === 0) {
        return;
      }

      const session = await this.connectionManager.getSession();

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          for (const deletion of deletions) {
            if (
              !deletion.entityName ||
              !deletion.observations ||
              deletion.observations.length === 0
            ) {
              continue;
            }

            // Step 1: Get the current entity
            const getQuery = `
              MATCH (e:Entity {name: $name})
              WHERE e.validTo IS NULL
              RETURN e
            `;

            const getResult = await txc.run(getQuery, { name: deletion.entityName });

            if (getResult.records.length === 0) {
              logger.warn(`Entity not found: ${deletion.entityName}`);
              continue;
            }

            const currentNode = getResult.records[0].get('e').properties;
            const currentObservations: string[] = JSON.parse(currentNode.observations || '[]');
            const updatedObservations = currentObservations.filter(
              (obs: string) => !deletion.observations.includes(obs)
            );

            // Nothing to delete -> no new version
            if (updatedObservations.length === currentObservations.length) {
              continue;
            }

            const now = Date.now();
            const newEntityId = uuidv4();

            // Step 2: Embedding for the new version (name + type + remaining observations)
            let embedding: number[] | null = null;
            if (this.embeddingService) {
              try {
                embedding = await this.embeddingService.generateEmbedding(
                  buildEntityEmbeddingText(currentNode.name, currentNode.entityType, updatedObservations)
                );
              } catch (error) {
                logger.error(`Failed to generate embedding for entity: ${deletion.entityName}`, error);
              }
            }

            // Step 3: Create the new version
            await txc.run(
              `CREATE (e:Entity {
                id: $id, name: $name, entityType: $entityType, observations: $observations,
                version: $version, createdAt: $createdAt, updatedAt: $now, validFrom: $now,
                validTo: null, changedBy: $changedBy, embedding: $embedding
              })`,
              {
                id: newEntityId,
                name: currentNode.name,
                entityType: currentNode.entityType,
                observations: JSON.stringify(updatedObservations),
                version: (currentNode.version || 0) + 1,
                createdAt: currentNode.createdAt,
                now,
                changedBy: null,
                embedding,
              }
            );

            // Step 4: Copy current relations to the new version
            for (const dir of ['out', 'in']) {
              const relQuery =
                dir === 'out'
                  ? `MATCH (old:Entity {id: $oldId})-[r:RELATES_TO]->(other:Entity)
                     WHERE r.validTo IS NULL AND other.validTo IS NULL
                     RETURN r, other.id AS otherId`
                  : `MATCH (other:Entity)-[r:RELATES_TO]->(old:Entity {id: $oldId})
                     WHERE r.validTo IS NULL AND other.validTo IS NULL
                     RETURN r, other.id AS otherId`;
              const rels = await txc.run(relQuery, { oldId: currentNode.id });
              for (const rec of rels.records) {
                const p = rec.get('r').properties;
                const otherId = rec.get('otherId');
                await txc.run(
                  `MATCH (a:Entity {id: $fromId}) MATCH (b:Entity {id: $toId})
                   CREATE (a)-[r:RELATES_TO {
                     id: $id, relationType: $relationType, strength: $strength,
                     confidence: $confidence, metadata: $metadata, version: $version,
                     createdAt: $createdAt, updatedAt: $now, validFrom: $now,
                     validTo: null, changedBy: $changedBy
                   }]->(b)`,
                  {
                    fromId: dir === 'out' ? newEntityId : otherId,
                    toId: dir === 'out' ? otherId : newEntityId,
                    id: uuidv4(),
                    relationType: p.relationType,
                    strength: p.strength ?? null,
                    confidence: p.confidence ?? null,
                    metadata: p.metadata ?? null,
                    version: p.version || 1,
                    createdAt: p.createdAt || now,
                    now,
                    changedBy: null,
                  }
                );
              }
            }

            // Step 5: Close the old version and its relations
            await txc.run(
              `MATCH (e:Entity {id: $id})-[r:RELATES_TO]->() WHERE r.validTo IS NULL SET r.validTo = $now`,
              { id: currentNode.id, now }
            );
            await txc.run(
              `MATCH ()-[r:RELATES_TO]->(e:Entity {id: $id}) WHERE r.validTo IS NULL SET r.validTo = $now`,
              { id: currentNode.id, now }
            );
            await txc.run(
              `MATCH (e:Entity {id: $id}) SET e.validTo = $now, e.embedding = null`,
              { id: currentNode.id, now }
            );
          }

          // Commit transaction
          await txc.commit();
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error('Error deleting observations in Neo4j', error);
      throw error;
    }
  }

  /**
   * Delete relations from the graph
   * @param relations Array of relations to delete
   */
  async deleteRelations(relations: Relation[]): Promise<void> {
    try {
      if (!relations || relations.length === 0) {
        return;
      }

      const session = await this.connectionManager.getSession();

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          for (const relation of relations) {
            // Delete relation query
            const deleteQuery =
              process.env.MEMENTO_SOFT_DELETE === 'false'
                ? `MATCH (from:Entity {name: $fromName})-[r:RELATES_TO]->(to:Entity {name: $toName})
                   WHERE r.relationType = $relationType AND $now IS NOT NULL
                   DELETE r`
                : `
              MATCH (from:Entity {name: $fromName})-[r:RELATES_TO]->(to:Entity {name: $toName})
              WHERE r.relationType = $relationType
              AND r.validTo IS NULL
              SET r.validTo = $now
            `;

            await txc.run(deleteQuery, {
              now: Date.now(),
              fromName: relation.from,
              toName: relation.to,
              relationType: relation.relationType,
            });
          }

          // Commit transaction
          await txc.commit();
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error('Error deleting relations in Neo4j', error);
      throw error;
    }
  }

  /**
   * Get an entity by name
   * @param entityName Name of the entity to retrieve
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getEntity(entityName: string): Promise<any | null> {
    try {
      // Query for entity by name
      const query = `
        MATCH (e:Entity {name: $name})
        WHERE e.validTo IS NULL
        RETURN e
      `;

      // Execute query
      const result = await this.connectionManager.executeQuery(query, { name: entityName });

      // Return null if no entity found
      if (result.records.length === 0) {
        return null;
      }

      // Convert node to entity
      const node = result.records[0].get('e').properties;
      return this.nodeToEntity(node);
    } catch (error) {
      logger.error(`Error retrieving entity ${entityName} from Neo4j`, error);
      throw error;
    }
  }

  /**
   * Get a specific relation by its source, target, and type
   * @param from Source entity name
   * @param to Target entity name
   * @param type Relation type
   */
  async getRelation(from: string, to: string, type: string): Promise<Relation | null> {
    try {
      // Query for relation
      const query = `
        MATCH (from:Entity {name: $fromName})-[r:RELATES_TO]->(to:Entity {name: $toName})
        WHERE r.relationType = $relationType
        AND r.validTo IS NULL AND from.validTo IS NULL AND to.validTo IS NULL
        RETURN r, from, to
      `;

      // Execute query
      const result = await this.connectionManager.executeQuery(query, {
        fromName: from,
        toName: to,
        relationType: type,
      });

      // Return null if no relation found
      if (result.records.length === 0) {
        return null;
      }

      // Convert relationship to relation
      const record = result.records[0];
      const rel = record.get('r').properties;
      const fromNode = record.get('from').properties;
      const toNode = record.get('to').properties;

      return this.relationshipToRelation(rel, fromNode.name, toNode.name);
    } catch (error) {
      logger.error(`Error retrieving relation from Neo4j`, error);
      throw error;
    }
  }

  /**
   * Update an existing relation with new properties
   * @param relation The relation with updated properties
   */
  async updateRelation(relation: Relation): Promise<void> {
    try {
      const session = await this.connectionManager.getSession();

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          // Step 1: Get the current relation
          const getQuery = `
            MATCH (from:Entity {name: $fromName})-[r:RELATES_TO]->(to:Entity {name: $toName})
            WHERE r.relationType = $relationType
            AND r.validTo IS NULL AND from.validTo IS NULL AND to.validTo IS NULL
            RETURN r
          `;

          const getResult = await txc.run(getQuery, {
            fromName: relation.from,
            toName: relation.to,
            relationType: relation.relationType,
          });

          if (getResult.records.length === 0) {
            throw new Error(
              `Relation not found: ${relation.from} -> ${relation.to} (${relation.relationType})`
            );
          }

          // Get relation properties
          const currentRel = getResult.records[0].get('r').properties;

          // Step 2: Update the relation with temporal versioning
          const now = Date.now();
          const newVersion = (currentRel.version || 0) + 1;
          const newRelationId = uuidv4();

          // Step 3: Mark the old relation as invalid
          const invalidateQuery = `
            MATCH (from:Entity {name: $fromName})-[r:RELATES_TO {id: $id}]->(to:Entity {name: $toName})
            SET r.validTo = $now
          `;

          await txc.run(invalidateQuery, {
            fromName: relation.from,
            toName: relation.to,
            id: currentRel.id,
            now,
          });

          // Step 4: Create the new version of the relation
          const createQuery = `
            MATCH (from:Entity {name: $fromName}) WHERE from.validTo IS NULL
            MATCH (to:Entity {name: $toName}) WHERE to.validTo IS NULL
            CREATE (from)-[r:RELATES_TO {
              id: $id,
              relationType: $relationType,
              strength: $strength,
              confidence: $confidence,
              metadata: $metadata,
              version: $version,
              createdAt: $createdAt,
              updatedAt: $now,
              validFrom: $now,
              validTo: null,
              changedBy: $changedBy
            }]->(to)
          `;

          const extendedRelation = relation as ExtendedRelation;
          const createParams = {
            id: newRelationId,
            fromName: relation.from,
            toName: relation.to,
            relationType: relation.relationType,
            strength: relation.strength !== undefined ? relation.strength : currentRel.strength,
            confidence:
              relation.confidence !== undefined ? relation.confidence : currentRel.confidence,
            metadata: relation.metadata ? JSON.stringify(relation.metadata) : currentRel.metadata,
            version: newVersion,
            createdAt: currentRel.createdAt,
            now,
            changedBy: extendedRelation.changedBy || null,
          };

          await txc.run(createQuery, createParams);

          // Commit transaction
          await txc.commit();
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error('Error updating relation in Neo4j', error);
      throw error;
    }
  }

  /**
   * Get the history of all versions of an entity
   * @param entityName The name of the entity to retrieve history for
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getEntityHistory(entityName: string): Promise<any[]> {
    try {
      // Query for entity history
      const query = `
        MATCH (e:Entity {name: $name})
        RETURN e
        ORDER BY e.validFrom ASC
      `;

      // Execute query
      const result = await this.connectionManager.executeQuery(query, { name: entityName });

      // Return empty array if no history found
      if (result.records.length === 0) {
        return [];
      }

      // Convert nodes to entities
      return result.records.map((record) => {
        const node = record.get('e').properties;
        return this.nodeToEntity(node);
      });
    } catch (error) {
      logger.error(`Error retrieving history for entity ${entityName} from Neo4j`, error);
      throw error;
    }
  }

  /**
   * Get the history of all versions of a relation
   * @param from Source entity name
   * @param to Target entity name
   * @param relationType Type of the relation
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getRelationHistory(from: string, to: string, relationType: string): Promise<any[]> {
    try {
      // Query for relation history
      const query = `
        MATCH (from:Entity {name: $fromName})-[r:RELATES_TO]->(to:Entity {name: $toName})
        WHERE r.relationType = $relationType
        RETURN r, from, to
        ORDER BY r.validFrom ASC
      `;

      // Execute query
      const result = await this.connectionManager.executeQuery(query, {
        fromName: from,
        toName: to,
        relationType,
      });

      // Return empty array if no history found
      if (result.records.length === 0) {
        return [];
      }

      // Convert relationships to relations
      return result.records.map((record) => {
        const rel = record.get('r').properties;
        const fromNode = record.get('from').properties;
        const toNode = record.get('to').properties;

        return this.relationshipToRelation(rel, fromNode.name, toNode.name);
      });
    } catch (error) {
      logger.error(`Error retrieving relation history from Neo4j`, error);
      throw error;
    }
  }

  /**
   * Get the state of the knowledge graph at a specific point in time
   * @param timestamp The timestamp to get the graph state at
   */
  async getGraphAtTime(timestamp: number): Promise<KnowledgeGraph> {
    try {
      const startTime = Date.now();

      // Query for entities valid at timestamp
      const entityQuery = `
        MATCH (e:Entity)
        WHERE e.validFrom <= $timestamp
        AND (e.validTo IS NULL OR e.validTo > $timestamp)
        RETURN e
      `;

      // Execute entity query
      const entityResult = await this.connectionManager.executeQuery(entityQuery, { timestamp });

      // Convert nodes to entities
      const entities = entityResult.records.map((record) => {
        const node = record.get('e').properties;
        return this.nodeToEntity(node);
      });

      // Query for relations valid at timestamp
      const relationQuery = `
        MATCH (from:Entity)-[r:RELATES_TO]->(to:Entity)
        WHERE r.validFrom <= $timestamp
        AND (r.validTo IS NULL OR r.validTo > $timestamp)
        RETURN r, from.name AS fromName, to.name AS toName
      `;

      // Execute relation query
      const relationResult = await this.connectionManager.executeQuery(relationQuery, {
        timestamp,
      });

      // Convert relationships to relations
      const relations = relationResult.records.map((record) => {
        const rel = record.get('r').properties;
        const fromName = record.get('fromName');
        const toName = record.get('toName');

        return this.relationshipToRelation(rel, fromName, toName);
      });

      const timeTaken = Date.now() - startTime;

      // Return the graph state at the timestamp
      return {
        entities,
        relations,
        total: entities.length,
        timeTaken,
      };
    } catch (error) {
      logger.error(`Error retrieving graph state at timestamp ${timestamp} from Neo4j`, error);
      throw error;
    }
  }

  /**
   * Get the current knowledge graph with confidence decay applied to relations
   * based on their age and the configured decay settings
   */
  async getDecayedGraph(): Promise<KnowledgeGraph> {
    try {
      // If decay is not enabled, just return the regular graph
      if (!this.decayConfig.enabled) {
        return this.loadGraph();
      }

      const startTime = Date.now();

      // Load entities
      const entityQuery = `
        MATCH (e:Entity)
        WHERE e.validTo IS NULL
        RETURN e
      `;

      const entityResult = await this.connectionManager.executeQuery(entityQuery, {});

      const entities = entityResult.records.map((record) => {
        const node = record.get('e').properties;
        return this.nodeToEntity(node);
      });

      // Calculate decay factor
      const halfLifeMs = this.decayConfig.halfLifeDays * 24 * 60 * 60 * 1000;
      const decayFactor = Math.log(0.5) / halfLifeMs;

      // Load relations and apply decay
      const relationQuery = `
        MATCH (from:Entity)-[r:RELATES_TO]->(to:Entity)
        WHERE r.validTo IS NULL AND from.validTo IS NULL AND to.validTo IS NULL
        RETURN r, from.name AS fromName, to.name AS toName
      `;

      const relationResult = await this.connectionManager.executeQuery(relationQuery, {});

      const relations = relationResult.records.map((record) => {
        const rel = record.get('r').properties;
        const fromName = record.get('fromName');
        const toName = record.get('toName');

        // Create base relation
        const relation = this.relationshipToRelation(rel, fromName, toName);

        // Apply decay if confidence is present
        if (relation.confidence !== null && relation.confidence !== undefined) {
          const extendedRelation = relation as ExtendedRelation;
          const ageDiff =
            startTime - (extendedRelation.validFrom || extendedRelation.createdAt || startTime);
          let decayedConfidence = relation.confidence * Math.exp(decayFactor * ageDiff);

          // Don't let confidence decay below minimum
          if (decayedConfidence < this.decayConfig.minConfidence) {
            decayedConfidence = this.decayConfig.minConfidence;
          }

          relation.confidence = decayedConfidence;
        }

        return relation;
      });

      const timeTaken = Date.now() - startTime;

      // Return the graph with decayed confidence values
      return {
        entities,
        relations,
        total: entities.length,
        timeTaken,
        diagnostics: {
          decay_info: {
            enabled: this.decayConfig.enabled,
            halfLifeDays: this.decayConfig.halfLifeDays,
            minConfidence: this.decayConfig.minConfidence,
            decayFactor,
          },
        },
      };
    } catch (error) {
      logger.error('Error getting decayed graph from Neo4j', error);
      throw error;
    }
  }

  /**
   * Store or update the embedding vector for an entity
   * @param entityName The name of the entity to update
   * @param embedding The embedding data to store
   */
  async updateEntityEmbedding(entityName: string, embedding: EntityEmbedding): Promise<void> {
    try {
      // Verify that the entity exists
      const entity = await this.getEntity(entityName);
      if (!entity) {
        throw new Error(`Entity ${entityName} not found`);
      }

      const session = await this.connectionManager.getSession();

      try {
        // Begin transaction
        const txc = session.beginTransaction();

        try {
          // Update the entity with the embedding
          const updateQuery = `
            MATCH (e:Entity {name: $name})
            WHERE e.validTo IS NULL
            SET e.embedding = $embedding,
                e.updatedAt = $now
            RETURN e
          `;

          await txc.run(updateQuery, {
            name: entityName,
            embedding: embedding.vector,
            now: Date.now(),
          });

          // Commit transaction
          await txc.commit();
        } catch (error) {
          // Rollback on error
          await txc.rollback();
          throw error;
        }
      } finally {
        // Close session
        await session.close();
      }
    } catch (error) {
      logger.error(`Error updating embedding for entity ${entityName} in Neo4j`, error);
      throw error;
    }
  }

  /**
   * Get the embedding vector for an entity
   * @param entityName The name of the entity
   * @returns Promise resolving to the EntityEmbedding or null if not found
   */
  async getEntityEmbedding(entityName: string): Promise<EntityEmbedding | null> {
    try {
      // Verify that the entity exists
      const entity = await this.getEntity(entityName);
      if (!entity) {
        logger.debug(`Entity not found when retrieving embedding: ${entityName}`);
        return null;
      }

      const session = await this.connectionManager.getSession();

      try {
        // Query to get the entity with its embedding
        const query = `
          MATCH (e:Entity {name: $name})
          WHERE e.validTo IS NULL
          RETURN e.embedding AS embedding
        `;

        const result = await session.run(query, { name: entityName });

        if (result.records.length === 0 || !result.records[0].get('embedding')) {
          logger.debug(`No embedding found for entity: ${entityName}`);
          return null;
        }

        const embeddingVector = result.records[0].get('embedding');

        // Return the embedding in the expected format
        return {
          vector: embeddingVector,
          model: 'unknown', // We don't store the model info in Neo4j
          lastUpdated: entity.updatedAt || Date.now(),
        };
      } finally {
        await session.close();
      }
    } catch (error) {
      logger.error(`Error retrieving embedding for entity ${entityName} from Neo4j`, error);
      return null;
    }
  }

  /**
   * Find entities similar to a query vector
   * @param queryVector The vector to compare against
   * @param limit Maximum number of results to return
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async findSimilarEntities(queryVector: number[], limit: number = 10): Promise<any[]> {
    try {
      // Direct vector search implementation using the approach proven to work in our test script
      logger.debug(`Neo4jStorageProvider: Using direct vector search with ${limit} limit`);

      const session = await this.connectionManager.getSession();

      try {
        const result = await session.run(
          `
          CALL db.index.vector.queryNodes(
            'entity_embeddings',
            $limit,
            $embedding
          )
          YIELD node, score
          RETURN node.name AS name, node.entityType AS entityType, score
          ORDER BY score DESC
          LIMIT $outLimit
        `,
          {
            // Oversampling: approximativer Index -> mehr Kandidaten holen, danach kuerzen
            limit: neo4j.int(Neo4jStorageProvider.vectorK(limit)),
            outLimit: neo4j.int(Math.floor(limit)),
            embedding: queryVector,
          }
        );

        const foundResults = result.records.length;
        logger.debug(`Neo4jStorageProvider: Direct vector search found ${foundResults} results`);

        if (foundResults > 0) {
          // Convert to entity objects
          const entityPromises = result.records.map(async (record) => {
            const entityName = record.get('name');
            const score = record.get('score');
            const entity = await this.getEntity(entityName);
            if (entity) {
              return {
                ...entity,
                score,
              };
            }
            return null;
          });

          const entities = (await Promise.all(entityPromises)).filter(Boolean);

          // Return only valid entities
          return entities.filter((entity) => entity && entity.validTo === null).slice(0, limit);
        }

        logger.debug('Neo4jStorageProvider: No results from vector search');
        return [];
      } finally {
        await session.close();
      }
    } catch (error) {
      logger.error('Error finding similar entities in Neo4j', error);
      return [];
    }
  }

  /**
   * Search for entities using semantic search
   * @param query The search query text
   * @param options Search options including semantic search parameters
   */
  async semanticSearch(
    query: string,
    options: SearchOptions & Neo4jSemanticSearchOptions = {}
  ): Promise<KnowledgeGraphWithDiagnostics> {
    if (options.hybridSearch) {
      return this.hybridSemanticSearch(query, options);
    }
    try {
      // Create diagnostics object for debugging
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const diagnostics: Record<string, any> = {
        query,
        startTime: Date.now(),
        stepsTaken: [],
      };

      // Log start of semantic search
      diagnostics.stepsTaken.push({
        step: 'start',
        timestamp: Date.now(),
        options: {
          query,
          hybridSearch: options.hybridSearch,
          hasQueryVector: !!options.queryVector,
          limit: options.limit,
          entityTypes: options.entityTypes,
          minSimilarity: options.minSimilarity,
        },
      });

      // Enhanced logging for semantic search
      logger.debug('Neo4jStorageProvider: Starting semantic search', {
        query,
        hybridSearch: options.hybridSearch,
        hasQueryVector: !!options.queryVector,
        limit: options.limit,
        entityTypes: options.entityTypes,
      });

      // Ensure vector store is initialized
      if (!this.vectorStore['initialized']) {
        logger.info('Neo4jStorageProvider: Vector store not initialized, initializing now');
        diagnostics.stepsTaken.push({
          step: 'vectorStoreInitialization',
          timestamp: Date.now(),
          status: 'started',
        });

        try {
          await this.vectorStore.initialize();
          logger.info(
            'Neo4jStorageProvider: Vector store initialized successfully for semantic search'
          );
          diagnostics.stepsTaken.push({
            step: 'vectorStoreInitialization',
            timestamp: Date.now(),
            status: 'success',
          });
        } catch (initError) {
          logger.error(
            'Neo4jStorageProvider: Failed to initialize vector store for semantic search',
            initError
          );
          diagnostics.stepsTaken.push({
            step: 'vectorStoreInitialization',
            timestamp: Date.now(),
            status: 'error',
            error: initError instanceof Error ? initError.message : String(initError),
          });
          // We'll continue but might fail if the vector operations are called
        }
      }

      // If no embedding service, log a warning
      if (!this.embeddingService) {
        logger.warn('Neo4jStorageProvider: No embedding service available for semantic search');
        diagnostics.stepsTaken.push({
          step: 'embeddingServiceCheck',
          timestamp: Date.now(),
          status: 'unavailable',
        });
      } else {
        diagnostics.stepsTaken.push({
          step: 'embeddingServiceCheck',
          timestamp: Date.now(),
          status: 'available',
          model: this.embeddingService.getProviderInfo().model,
          dimensions: this.embeddingService.getProviderInfo().dimensions,
        });
      }

      // Generate query vector if not provided and embedding service is available
      if (!options.queryVector && this.embeddingService) {
        try {
          logger.debug('Neo4jStorageProvider: Generating query vector for semantic search');
          diagnostics.stepsTaken.push({
            step: 'generateQueryEmbedding',
            timestamp: Date.now(),
            status: 'started',
          });

          options.queryVector = await this.embeddingService.generateQueryEmbedding(query);

          diagnostics.stepsTaken.push({
            step: 'generateQueryEmbedding',
            timestamp: Date.now(),
            status: 'success',
            vectorLength: options.queryVector.length,
            sampleValues: options.queryVector.slice(0, 3),
          });

          logger.debug('Neo4jStorageProvider: Query vector generated successfully', {
            vectorLength: options.queryVector.length,
          });
        } catch (embedError) {
          diagnostics.stepsTaken.push({
            step: 'generateQueryEmbedding',
            timestamp: Date.now(),
            status: 'error',
            error: embedError instanceof Error ? embedError.message : String(embedError),
          });

          logger.error(
            'Neo4jStorageProvider: Failed to generate query vector for semantic search',
            embedError
          );
        }
      } else if (options.queryVector) {
        diagnostics.stepsTaken.push({
          step: 'searchMethod',
          timestamp: Date.now(),
          method: 'vectorOnly',
        });

        const searchLimit = Math.floor(options.limit || 10);
        const minSimilarity = options.minSimilarity || 0.6;

        diagnostics.stepsTaken.push({
          step: 'vectorSearch',
          timestamp: Date.now(),
          status: 'started',
          limit: searchLimit,
          minSimilarity,
        });

        // DIRECT VECTOR SEARCH IMPLEMENTATION
        // Instead of using findSimilarEntities - which isn't working in the MCP context
        // we'll directly use the working technique from our test script
        try {
          const session = await this.connectionManager.getSession();

          try {
            const vectorResult = await session.run(
              `
              CALL db.index.vector.queryNodes(
                'entity_embeddings',
                $limit,
                $embedding
              )
              YIELD node, score
              WHERE score >= $minScore
              RETURN node.name AS name, node.entityType AS entityType, score
              ORDER BY score DESC
              LIMIT $outLimit
            `,
              {
                limit: neo4j.int(Neo4jStorageProvider.vectorK(searchLimit)),
                outLimit: neo4j.int(searchLimit),
                embedding: options.queryVector,
                minScore: minSimilarity,
              }
            );

            const foundResults = vectorResult.records.length;
            logger.debug(
              `Neo4jStorageProvider: Direct vector search found ${foundResults} results`
            );

            if (foundResults > 0) {
              // Convert to EntityData objects
              const entityPromises = vectorResult.records.map(async (record) => {
                const entityName = record.get('name');
                return this.getEntity(entityName);
              });

              const entities = (await Promise.all(entityPromises)).filter(Boolean);

              diagnostics.stepsTaken.push({
                step: 'vectorSearch',
                timestamp: Date.now(),
                status: 'completed',
                resultsCount: entities.length,
              });

              // If no entities found after filtering, return empty result
              if (entities.length === 0) {
                diagnostics.endTime = Date.now();
                diagnostics.totalTimeTaken = diagnostics.endTime - diagnostics.startTime;

                // Only include diagnostics if DEBUG is enabled
                const result: KnowledgeGraphWithDiagnostics = { entities: [], relations: [] };
                if (process.env.DEBUG === 'true') {
                  result.diagnostics = diagnostics;
                }

                return result;
              }

              // Get related relations
              const entityNames = entities.map((e) => e.name);
              // openNodes liefert die Datenbank-Reihenfolge -> Rangfolge und Score der Vektorsuche wiederherstellen
              const scoreByName = new Map<string, number>(
                vectorResult.records.map((r) => [r.get('name') as string, Number(r.get('score'))])
              );
              const finalGraph = Neo4jStorageProvider.rankByScore(
                await this.openNodes(entityNames),
                scoreByName
              );

              diagnostics.endTime = Date.now();
              diagnostics.totalTimeTaken = diagnostics.endTime - diagnostics.startTime;

              // Only include diagnostics if DEBUG is enabled
              if (process.env.DEBUG === 'true') {
                return {
                  ...finalGraph,
                  diagnostics,
                };
              }

              return finalGraph;
            } else {
              // No results from vector search
              diagnostics.stepsTaken.push({
                step: 'vectorSearch',
                timestamp: Date.now(),
                status: 'completed',
                resultsCount: 0,
              });

              diagnostics.endTime = Date.now();
              diagnostics.totalTimeTaken = diagnostics.endTime - diagnostics.startTime;

              // Only include diagnostics if DEBUG is enabled
              const result: KnowledgeGraphWithDiagnostics = { entities: [], relations: [] };
              if (process.env.DEBUG === 'true') {
                result.diagnostics = diagnostics;
              }

              return result;
            }
          } catch (error) {
            logger.error(
              `Neo4jStorageProvider: Direct vector search error: ${error instanceof Error ? error.message : String(error)}`
            );
            diagnostics.stepsTaken.push({
              step: 'vectorSearch',
              timestamp: Date.now(),
              status: 'error',
              error: error instanceof Error ? error.message : String(error),
            });
          } finally {
            await session.close();
          }
        } catch (error) {
          logger.error(
            `Neo4jStorageProvider: Direct vector search session error: ${error instanceof Error ? error.message : String(error)}`
          );
        }

        // If we get here, the direct approach failed, fall back to original implementation
        const results = await this.findSimilarEntities(
          options.queryVector,
          searchLimit * 2 // findSimilarEntities will handle neo4j.int conversion
        );

        // Filter by min similarity and entity types
        const filteredResults = results
          .filter((result) => result.score >= minSimilarity)
          .filter((result) => {
            if (!options.entityTypes || options.entityTypes.length === 0) {
              return true;
            }
            return options.entityTypes.includes(result.entityType);
          })
          .slice(0, searchLimit);

        diagnostics.stepsTaken.push({
          step: 'filterResults',
          timestamp: Date.now(),
          status: 'completed',
          filteredResultsCount: filteredResults.length,
        });

        // If no results, return empty graph
        if (filteredResults.length === 0) {
          diagnostics.stepsTaken.push({
            step: 'finalResult',
            timestamp: Date.now(),
            status: 'empty',
          });

          diagnostics.endTime = Date.now();
          diagnostics.totalTimeTaken = diagnostics.endTime - diagnostics.startTime;

          // Only include diagnostics if DEBUG is enabled
          const result: KnowledgeGraphWithDiagnostics = { entities: [], relations: [] };
          if (process.env.DEBUG === 'true') {
            result.diagnostics = diagnostics;
          }

          return result;
        }

        // Get the entities and relations
        const entityNames = filteredResults.map((r) => r.name);

        diagnostics.stepsTaken.push({
          step: 'openNodes',
          timestamp: Date.now(),
          status: 'started',
          entityNames,
        });

        const finalGraph = Neo4jStorageProvider.rankByScore(
          await this.openNodes(entityNames),
          new Map<string, number>(filteredResults.map((r) => [r.name as string, Number(r.score)]))
        );

        diagnostics.stepsTaken.push({
          step: 'openNodes',
          timestamp: Date.now(),
          status: 'completed',
          entitiesCount: finalGraph.entities.length,
          relationsCount: finalGraph.relations.length,
        });

        diagnostics.endTime = Date.now();
        diagnostics.totalTimeTaken = diagnostics.endTime - diagnostics.startTime;

        // Only include diagnostics if DEBUG is enabled
        if (process.env.DEBUG === 'true') {
          return {
            ...finalGraph,
            diagnostics,
          };
        }

        return finalGraph;
      }

      // If no query vector provided, fall back to text search
      diagnostics.stepsTaken.push({
        step: 'searchMethod',
        timestamp: Date.now(),
        method: 'textOnly',
        reason: 'No query vector available',
      });

      const textSearchLimit = Math.floor(options.limit || 10);

      diagnostics.stepsTaken.push({
        step: 'textSearch',
        timestamp: Date.now(),
        status: 'started',
        limit: textSearchLimit,
      });

      const textResults = await this.searchNodes(query, { ...options, limit: textSearchLimit });

      diagnostics.stepsTaken.push({
        step: 'textSearch',
        timestamp: Date.now(),
        status: 'completed',
        resultsCount: textResults.entities.length,
        timeTaken: textResults.timeTaken,
      });

      diagnostics.endTime = Date.now();
      diagnostics.totalTimeTaken = diagnostics.endTime - diagnostics.startTime;

      // Only include diagnostics if DEBUG is enabled
      if (process.env.DEBUG === 'true') {
        return {
          ...textResults,
          diagnostics,
        };
      }

      return textResults;
    } catch (error) {
      logger.error('Error performing semantic search in Neo4j', error);
      throw error;
    }
  }

  /**
   * Direct diagnostic method to check Neo4j vector embeddings
   * Bypasses all abstractions to query the database directly
   */
  async diagnoseVectorSearch(): Promise<Record<string, unknown>> {
    try {
      // First, make sure vector store is initialized
      if (!this.vectorStore['initialized']) {
        try {
          await this.vectorStore.initialize();
        } catch {
          // Continue even if initialization fails
        }
      }

      // Check if we can access the diagnostic method
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (typeof (this.vectorStore as any).diagnosticGetEntityEmbeddings === 'function') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return await (this.vectorStore as any).diagnosticGetEntityEmbeddings();
      } else {
        return {
          error: 'Diagnostic method not available',
          vectorStoreType: this.vectorStore.constructor.name,
        };
      }
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Regenerate embeddings for all entities in the knowledge graph
   * @param options Configuration options for regeneration
   * @returns Statistics about the regeneration process
   */
  async regenerateAllEmbeddings(options: {
    batchSize?: number;
    delayMs?: number;
    force?: boolean;
  }): Promise<{
    total: number;
    processed: number;
    succeeded: number;
    failed: number;
    skipped: number;
    errors: string[];
  }> {
    const batchSize = options.batchSize || 10;
    const delayMs = options.delayMs || 1000;
    const force = options.force !== false;

    const result = {
      total: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      errors: [] as string[],
    };

    // Check if embedding service is available
    if (!this.embeddingService) {
      throw new Error('Embedding service not available');
    }

    try {
      // Get all entity names
      const session = await this.connectionManager.getSession();

      try {
        const countQuery = `
          MATCH (e:Entity)
          WHERE e.validTo IS NULL
          RETURN count(e) as total
        `;
        const countResult = await session.run(countQuery);
        result.total = countResult.records[0]?.get('total')?.toNumber() || 0;

        if (result.total === 0) {
          logger.info('No entities found for embedding regeneration');
          return result;
        }

        logger.info(`Starting embedding regeneration for ${result.total} entities`);

        // Process in batches
        let skip = 0;

        while (skip < result.total) {
          const batchQuery = `
            MATCH (e:Entity)
            WHERE e.validTo IS NULL
            RETURN e.name as name, e.entityType as entityType, e.observations as observations, e.embedding as embedding
            ORDER BY e.name
            SKIP $skip
            LIMIT $limit
          `;

          const batchResult = await session.run(batchQuery, {
            skip: neo4j.int(skip),
            limit: neo4j.int(batchSize),
          });

          for (const record of batchResult.records) {
            const entityName = record.get('name');
            const observations = record.get('observations');
            const existingEmbedding = record.get('embedding');

            result.processed++;

            // Skip if embedding exists and force is false
            if (!force && existingEmbedding && Array.isArray(existingEmbedding) && existingEmbedding.length > 0) {
              result.skipped++;
              logger.debug(`Skipping entity ${entityName} - embedding already exists`);
              continue;
            }

            try {
              // Parse observations
              let observationsArray: string[] = [];
              if (observations) {
                if (typeof observations === 'string') {
                  try {
                    observationsArray = JSON.parse(observations);
                  } catch {
                    observationsArray = [observations];
                  }
                } else if (Array.isArray(observations)) {
                  observationsArray = observations;
                }
              }

              // Generate embedding text
              const text = buildEntityEmbeddingText(
                entityName,
                record.get('entityType'),
                observationsArray
              );

              // Generate embedding
              const embedding = await this.embeddingService.generateEmbedding(text);

              // Update entity with new embedding
              const updateQuery = `
                MATCH (e:Entity {name: $name})
                WHERE e.validTo IS NULL
                SET e.embedding = $embedding, e.updatedAt = $now
              `;

              await session.run(updateQuery, {
                name: entityName,
                embedding: embedding,
                now: Date.now(),
              });

              result.succeeded++;
              logger.debug(`Successfully regenerated embedding for entity: ${entityName}`);
            } catch (error) {
              result.failed++;
              const errorMsg = `Failed to regenerate embedding for ${entityName}: ${error instanceof Error ? error.message : String(error)}`;
              result.errors.push(errorMsg);
              logger.error(errorMsg);
            }
          }

          skip += batchSize;

          // Add delay between batches to respect rate limits
          if (skip < result.total && delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }

          logger.info(`Embedding regeneration progress: ${result.processed}/${result.total}`);
        }
      } finally {
        await session.close();
      }

      logger.info(`Embedding regeneration completed: ${result.succeeded} succeeded, ${result.failed} failed, ${result.skipped} skipped`);
      return result;
    } catch (error) {
      logger.error('Error during embedding regeneration', error);
      throw error;
    }
  }
}
