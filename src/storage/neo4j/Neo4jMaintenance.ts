/* eslint-disable @typescript-eslint/no-explicit-any */
import { v4 as uuidv4 } from 'uuid';
import type { Neo4jConnectionManager } from './Neo4jConnectionManager.js';
import type { EmbeddingService } from '../../embeddings/EmbeddingService.js';
import { buildEntityEmbeddingText } from '../../embeddings/entityText.js';
import { findDuplicateNames, type NamedEntity } from './duplicates.js';
import { logger } from '../../utils/logger.js';

/**
 * Maintenance operations for the temporal knowledge graph (maintenance_report,
 * maintenance_fix, merge_entities). Uses only standard Cypher so that it runs on
 * Neo4j (Community/Enterprise) as well as on relate.
 * Nothing is ever hard-deleted: closing means setting validTo.
 */
export class Neo4jMaintenance {
  constructor(
    private connectionManager: Neo4jConnectionManager,
    private embeddingService: EmbeddingService | null
  ) {}

  private async q(query: string, params: Record<string, unknown> = {}): Promise<any[]> {
    const res = await this.connectionManager.executeQuery(query, params);
    return res.records.map((r: any) => r.toObject());
  }

  private static num(v: any): number {
    if (v === null || v === undefined) return 0;
    return typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
  }

  private static parseObs(raw: unknown): string[] {
    if (Array.isArray(raw)) return raw.map(String);
    if (typeof raw === 'string') {
      try {
        const v = JSON.parse(raw);
        return Array.isArray(v) ? v.map(String) : [String(v)];
      } catch {
        return [raw];
      }
    }
    return [];
  }

  // ------------------------------------------------------------------ report
  async report(options: { staleDays?: number; sampleSize?: number } = {}): Promise<any> {
    const staleDays = options.staleDays ?? 30;
    const n = options.sampleSize ?? 25;
    const N = Neo4jMaintenance.num;

    const entities = await this.q(
      `MATCH (e:Entity) WHERE e.validTo IS NULL
       RETURN e.name AS name, e.entityType AS entityType, e.observations AS observations,
              e.updatedAt AS updatedAt, e.embedding IS NULL AS noEmbedding`
    );
    const totals = (await this.q(
      `MATCH (e:Entity) WITH count(e) AS nodes
       OPTIONAL MATCH ()-[r:RELATES_TO]->() RETURN nodes, count(r) AS rels`
    ))[0];
    const staleRels = await this.q(
      `MATCH (a:Entity)-[r:RELATES_TO]->(b:Entity)
       WHERE r.validTo IS NULL AND (a.validTo IS NOT NULL OR b.validTo IS NOT NULL)
       RETURN a.name AS from, b.name AS to, r.relationType AS type`
    );
    const currentRels = await this.q(
      `MATCH (a:Entity)-[r:RELATES_TO]->(b:Entity)
       WHERE r.validTo IS NULL AND a.validTo IS NULL AND b.validTo IS NULL
       RETURN a.name AS from, b.name AS to, r.relationType AS type`
    );

    // duplicate relations
    const relCount = new Map<string, number>();
    for (const r of currentRels) {
      const k = `${r.from}\u0000${r.to}\u0000${r.type}`;
      relCount.set(k, (relCount.get(k) || 0) + 1);
    }
    const duplicateRelations = [...relCount.entries()]
      .filter(([, c]) => c > 1)
      .map(([k, c]) => {
        const [from, to, type] = k.split('\u0000');
        return { from, to, type, count: c };
      });

    // isolated entities
    const connected = new Set<string>();
    for (const r of currentRels) {
      connected.add(r.from);
      connected.add(r.to);
    }
    const isolated = entities.filter((e) => !connected.has(e.name)).map((e) => `${e.name} (${e.entityType})`);

    // possible duplicate entities (pairs, same logic as the create_entities guard)
    const list: NamedEntity[] = entities.map((e) => ({ name: e.name, entityType: e.entityType }));
    const seen = new Set<string>();
    const duplicateEntities: { a: string; b: string; typeA: string; typeB: string }[] = [];
    for (const e of list) {
      for (const d of findDuplicateNames(e.name, list)) {
        const key = [e.name, d.name].sort().join('\u0000');
        if (seen.has(key)) continue;
        seen.add(key);
        duplicateEntities.push({ a: e.name, b: d.name, typeA: e.entityType, typeB: d.entityType });
      }
    }

    // duplicate observations inside an entity
    const duplicateObservations: { entity: string; duplicates: string[] }[] = [];
    for (const e of entities) {
      const obs = Neo4jMaintenance.parseObs(e.observations);
      const cnt = new Map<string, number>();
      for (const o of obs) cnt.set(o.trim(), (cnt.get(o.trim()) || 0) + 1);
      const d = [...cnt.entries()].filter(([, c]) => c > 1).map(([o, c]) => `${c}x ${o.slice(0, 120)}`);
      if (d.length) duplicateObservations.push({ entity: e.name, duplicates: d });
    }

    // stale open items
    const cutoff = Date.now() - staleDays * 86400000;
    const staleOpenItems: { entity: string; lastChange: string; openItems: string[] }[] = [];
    for (const e of entities) {
      const open = Neo4jMaintenance.parseObs(e.observations).filter((o) => /\bOFFEN\b|\bZU KLÄREN\b|\bTODO\b/.test(o));
      const upd = N(e.updatedAt);
      if (open.length && upd && upd < cutoff) {
        staleOpenItems.push({
          entity: e.name,
          lastChange: new Date(upd).toISOString().slice(0, 10),
          openItems: open.map((o) => o.slice(0, 160)),
        });
      }
    }
    staleOpenItems.sort((a, b) => a.lastChange.localeCompare(b.lastChange));

    // relation type variants (same type written differently)
    const typeCount = new Map<string, number>();
    for (const r of currentRels) typeCount.set(r.type, (typeCount.get(r.type) || 0) + 1);
    const normType = (t: string) => t.toLowerCase().replace(/[_\s-]+/g, ' ').trim();
    const groups = new Map<string, string[]>();
    for (const t of typeCount.keys()) {
      const k = normType(t);
      groups.set(k, [...(groups.get(k) || []), t]);
    }
    const relationTypeVariants = [...groups.values()].filter((g) => g.length > 1);

    const missingEmbeddings = entities.filter((e) => e.noEmbedding).map((e) => e.name);

    return {
      summary: {
        currentEntities: entities.length,
        totalVersions: N(totals?.nodes),
        currentRelations: currentRels.length,
        totalRelations: N(totals?.rels),
        relationsOnClosedVersions: staleRels.length,
        duplicateRelations: duplicateRelations.reduce((s, d) => s + d.count - 1, 0),
        possibleDuplicateEntities: duplicateEntities.length,
        entitiesWithDuplicateObservations: duplicateObservations.length,
        missingEmbeddings: missingEmbeddings.length,
        isolatedEntities: isolated.length,
        staleOpenItems: staleOpenItems.length,
        relationTypes: typeCount.size,
        relationTypeVariantGroups: relationTypeVariants.length,
      },
      autoFixable: {
        relationsOnClosedVersions: staleRels.slice(0, n),
        duplicateRelations: duplicateRelations.slice(0, n),
        duplicateObservations: duplicateObservations.slice(0, n),
        missingEmbeddings: missingEmbeddings.slice(0, n),
      },
      needsDecision: {
        possibleDuplicateEntities: duplicateEntities.slice(0, n * 2),
        isolatedEntities: isolated.slice(0, n * 2),
        staleOpenItems: staleOpenItems.slice(0, n),
        relationTypeVariants,
      },
      hint:
        'autoFixable can be repaired with maintenance_fix (dryRun first). needsDecision requires the user: ' +
        'merge_entities for confirmed duplicates, create_relations for isolated entities.',
    };
  }

  // ------------------------------------------------------------- versioning
  /**
   * Writes a new version of an entity with the given observations: embedding is
   * regenerated, current relations are copied, the old version and its relations
   * are closed. Must run inside a transaction. Returns the id of the new version.
   */
  async writeNewVersion(txc: any, current: any, observations: string[], now: number): Promise<string> {
    const newId = uuidv4();
    let embedding: number[] | null = null;
    if (this.embeddingService) {
      try {
        embedding = await this.embeddingService.generateEmbedding(
          buildEntityEmbeddingText(current.name, current.entityType, observations)
        );
      } catch (error) {
        logger.error(`Maintenance: embedding failed for ${current.name}`, error);
      }
    }
    await txc.run(
      `CREATE (e:Entity {
         id: $id, name: $name, entityType: $entityType, observations: $observations,
         version: $version, createdAt: $createdAt, updatedAt: $now, validFrom: $now,
         validTo: null, changedBy: $changedBy, embedding: $embedding })`,
      {
        id: newId,
        name: current.name,
        entityType: current.entityType,
        observations: JSON.stringify(observations),
        version: Neo4jMaintenance.num(current.version) + 1,
        createdAt: current.createdAt ?? now,
        now,
        changedBy: 'maintenance',
        embedding,
      }
    );
    await this.copyRelations(txc, current.id, newId, now, null);
    await this.closeEntity(txc, current.id, now);
    return newId;
  }

  /** Copies all current relations of entity oldId to entity newId (skipping self-loops to skipId). */
  async copyRelations(txc: any, oldId: string, newId: string, now: number, skipOtherId: string | null): Promise<number> {
    let copied = 0;
    for (const dir of ['out', 'in'] as const) {
      const res = await txc.run(
        dir === 'out'
          ? `MATCH (o:Entity {id: $oldId})-[r:RELATES_TO]->(x:Entity)
             WHERE r.validTo IS NULL AND x.validTo IS NULL RETURN properties(r) AS p, x.id AS xid`
          : `MATCH (x:Entity)-[r:RELATES_TO]->(o:Entity {id: $oldId})
             WHERE r.validTo IS NULL AND x.validTo IS NULL RETURN properties(r) AS p, x.id AS xid`,
        { oldId }
      );
      for (const rec of res.records) {
        const p = rec.get('p');
        const xid = rec.get('xid');
        if (xid === newId || xid === oldId || (skipOtherId && xid === skipOtherId)) continue;
        const fromId = dir === 'out' ? newId : xid;
        const toId = dir === 'out' ? xid : newId;
        // skip if an identical current relation already exists
        const exists = await txc.run(
          `MATCH (a:Entity {id: $fromId})-[r:RELATES_TO]->(b:Entity {id: $toId})
           WHERE r.validTo IS NULL AND r.relationType = $type RETURN count(r) AS c`,
          { fromId, toId, type: p.relationType }
        );
        if (Neo4jMaintenance.num(exists.records[0].get('c')) > 0) continue;
        await txc.run(
          `MATCH (a:Entity {id: $fromId}) MATCH (b:Entity {id: $toId})
           CREATE (a)-[r:RELATES_TO {
             id: $id, relationType: $relationType, strength: $strength, confidence: $confidence,
             metadata: $metadata, version: $version, createdAt: $createdAt, updatedAt: $now,
             validFrom: $now, validTo: null, changedBy: $changedBy }]->(b)`,
          {
            fromId,
            toId,
            id: uuidv4(),
            relationType: p.relationType,
            strength: p.strength ?? null,
            confidence: p.confidence ?? null,
            metadata: p.metadata ?? null,
            version: p.version ?? 1,
            createdAt: p.createdAt ?? now,
            now,
            changedBy: 'maintenance',
          }
        );
        copied++;
      }
    }
    return copied;
  }

  async closeEntity(txc: any, id: string, now: number, extra: Record<string, unknown> = {}): Promise<void> {
    await txc.run(
      `MATCH (e:Entity {id: $id})-[r:RELATES_TO]->() WHERE r.validTo IS NULL SET r.validTo = $now`,
      { id, now }
    );
    await txc.run(
      `MATCH ()-[r:RELATES_TO]->(e:Entity {id: $id}) WHERE r.validTo IS NULL SET r.validTo = $now`,
      { id, now }
    );
    await txc.run(`MATCH (e:Entity {id: $id}) SET e.validTo = $now, e.embedding = null`, { id, now });
    if (extra.mergedInto) {
      await txc.run(`MATCH (e:Entity {id: $id}) SET e.mergedInto = $m`, { id, m: extra.mergedInto });
    }
  }

  // --------------------------------------------------------------------- fix
  /** MEMENTO_MAINTENANCE_WRITE=false: maintenance tools only report and dry-run */
  private static writeAllowed(): boolean {
    return process.env.MEMENTO_MAINTENANCE_WRITE !== 'false';
  }

  async fix(options: { dryRun?: boolean; actions?: string[] } = {}): Promise<any> {
    if (options.dryRun === false && !Neo4jMaintenance.writeAllowed()) {
      throw new Error('maintenance_fix: Schreiben ist fuer diese Datenbank deaktiviert (MEMENTO_MAINTENANCE_WRITE=false). Nur Probelauf moeglich.');
    }
    const dryRun = options.dryRun !== false;
    const actions = options.actions?.length ? options.actions : ['relations', 'duplicate_observations', 'embeddings'];
    const now = Date.now();
    const N = Neo4jMaintenance.num;
    const out: any = { dryRun, actions, results: {} };

    if (actions.includes('relations')) {
      const current = new Map<string, string>(
        (await this.q('MATCH (e:Entity) WHERE e.validTo IS NULL RETURN e.name AS n, e.id AS id')).map((r) => [r.n, r.id])
      );
      const stale = await this.q(
        `MATCH (a:Entity)-[r:RELATES_TO]->(b:Entity)
         WHERE r.validTo IS NULL AND (a.validTo IS NOT NULL OR b.validTo IS NOT NULL)
         RETURN r.id AS rid, properties(r) AS p, a.name AS an, b.name AS bn, a.validTo AS av, b.validTo AS bv`
      );
      const existing = new Set(
        (await this.q(
          `MATCH (a:Entity)-[r:RELATES_TO]->(b:Entity)
           WHERE r.validTo IS NULL AND a.validTo IS NULL AND b.validTo IS NULL
           RETURN a.id AS f, b.id AS t, r.relationType AS ty`
        )).map((r) => `${r.f}|${r.t}|${r.ty}`)
      );
      let moved = 0;
      let closed = 0;
      const session = await this.connectionManager.getSession();
      const txc = dryRun ? null : session.beginTransaction();
      try {
        for (const r of stale) {
          const cf = current.get(r.an);
          const ct = current.get(r.bn);
          const key = `${cf}|${ct}|${r.p.relationType}`;
          if (cf && ct && cf !== ct && !existing.has(key)) {
            if (txc) {
              await txc.run(
                `MATCH (a:Entity {id: $f}) MATCH (b:Entity {id: $t})
                 CREATE (a)-[r:RELATES_TO]->(b) SET r = $p`,
                {
                  f: cf,
                  t: ct,
                  p: Object.fromEntries(
                    Object.entries({ ...r.p, id: uuidv4(), updatedAt: now, changedBy: 'maintenance' }).filter(
                      ([, v]) => v !== null && v !== undefined
                    )
                  ),
                }
              );
            }
            existing.add(key);
            moved++;
          }
          const ends = [r.av, r.bv].filter((v) => v !== null && v !== undefined).map(N);
          let vt = Math.min(...ends);
          const vf = N(r.p.validFrom);
          if (vt < vf) vt = vf; // artefact of the old bug: never valid
          if (txc) {
            await txc.run(
              `MATCH ()-[r:RELATES_TO {id: $id}]->() WHERE r.validTo IS NULL SET r.validTo = $vt`,
              { id: r.rid, vt }
            );
          }
          closed++;
        }
        // duplicate current relations: keep the oldest
        const rows = await this.q(
          `MATCH (a:Entity)-[r:RELATES_TO]->(b:Entity)
           WHERE r.validTo IS NULL AND a.validTo IS NULL AND b.validTo IS NULL
           RETURN a.id AS f, b.id AS t, r.relationType AS ty, r.id AS rid,
                  coalesce(r.createdAt, 0) AS ca, coalesce(r.validFrom, 0) AS vf`
        );
        const groups = new Map<string, any[]>();
        for (const r of rows) {
          const k = `${r.f}|${r.t}|${r.ty}`;
          groups.set(k, [...(groups.get(k) || []), r]);
        }
        let dups = 0;
        for (const g of groups.values()) {
          if (g.length < 2) continue;
          g.sort((x, y) => N(x.ca) - N(y.ca) || N(x.vf) - N(y.vf));
          for (const r of g.slice(1)) {
            if (txc) {
              await txc.run(`MATCH ()-[r:RELATES_TO {id: $id}]->() SET r.validTo = $vt`, {
                id: r.rid,
                vt: Math.max(N(r.vf), 0),
              });
            }
            dups++;
          }
        }
        if (txc) await txc.commit();
        out.results.relations = { closedOnOldVersions: closed, movedToCurrentVersion: moved, duplicatesClosed: dups };
      } catch (e) {
        if (txc) await txc.rollback();
        throw e;
      } finally {
        await session.close();
      }
    }

    if (actions.includes('duplicate_observations')) {
      const entities = await this.q(
        `MATCH (e:Entity) WHERE e.validTo IS NULL
         RETURN e.id AS id, e.name AS name, e.entityType AS entityType, e.observations AS observations,
                e.version AS version, e.createdAt AS createdAt`
      );
      const changed: { entity: string; removed: number }[] = [];
      for (const e of entities) {
        const obs = Neo4jMaintenance.parseObs(e.observations);
        const seen = new Set<string>();
        const dedup = obs.filter((o) => {
          const k = o.trim();
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
        if (dedup.length === obs.length) continue;
        changed.push({ entity: e.name, removed: obs.length - dedup.length });
        if (!dryRun) {
          const session = await this.connectionManager.getSession();
          const txc = session.beginTransaction();
          try {
            await this.writeNewVersion(txc, e, dedup, Date.now());
            await txc.commit();
          } catch (err) {
            await txc.rollback();
            throw err;
          } finally {
            await session.close();
          }
        }
      }
      out.results.duplicateObservations = changed;
    }

    if (actions.includes('embeddings')) {
      const missing = await this.q(
        `MATCH (e:Entity) WHERE e.validTo IS NULL AND e.embedding IS NULL
         RETURN e.id AS id, e.name AS name, e.entityType AS entityType, e.observations AS observations`
      );
      let done = 0;
      const failed: string[] = [];
      if (!dryRun && this.embeddingService) {
        for (const e of missing) {
          try {
            const emb = await this.embeddingService.generateEmbedding(
              buildEntityEmbeddingText(e.name, e.entityType, Neo4jMaintenance.parseObs(e.observations))
            );
            await this.q('MATCH (e:Entity {id: $id}) SET e.embedding = $emb', { id: e.id, emb });
            done++;
          } catch {
            failed.push(e.name);
          }
        }
      }
      out.results.embeddings = { missing: missing.map((e) => e.name), generated: done, failed };
    }
    if (dryRun) out.hint = 'Probelauf - nichts geaendert. Mit dryRun: false ausfuehren.';
    return out;
  }

  // ------------------------------------------------------------------- merge
  async merge(target: string, sources: string[], options: { dryRun?: boolean } = {}): Promise<any> {
    if (options.dryRun === false && !Neo4jMaintenance.writeAllowed()) {
      throw new Error('merge_entities: Schreiben ist fuer diese Datenbank deaktiviert (MEMENTO_MAINTENANCE_WRITE=false). Nur Probelauf moeglich.');
    }
    const dryRun = options.dryRun !== false;
    const names = [target, ...sources];
    if (sources.length === 0) throw new Error('merge_entities: mindestens eine Quelle angeben');
    if (sources.includes(target)) throw new Error('merge_entities: Ziel darf nicht unter den Quellen sein');
    const rows = await this.q(
      `MATCH (e:Entity) WHERE e.validTo IS NULL AND e.name IN $names
       RETURN e.id AS id, e.name AS name, e.entityType AS entityType, e.observations AS observations,
              e.version AS version, e.createdAt AS createdAt`,
      { names }
    );
    const byName = new Map(rows.map((r) => [r.name, r]));
    const missing = names.filter((n) => !byName.has(n));
    if (missing.length) throw new Error(`merge_entities: nicht gefunden (aktuelle Version): ${missing.join(', ')}`);

    const t = byName.get(target);
    const tObs = Neo4jMaintenance.parseObs(t.observations);
    const have = new Set(tObs.map((o) => o.trim()));
    const today = new Date().toISOString().slice(0, 10);
    const merged = [...tObs];
    const plan: any[] = [];
    for (const sName of sources) {
      const s = byName.get(sName);
      const sObs = Neo4jMaintenance.parseObs(s.observations);
      const added = sObs.filter((o) => !have.has(o.trim()));
      added.forEach((o) => have.add(o.trim()));
      merged.push(...added);
      merged.push(`Zusammengeführt aus "${sName}" (${s.entityType}) am ${today}`);
      const rels = await this.q(
        `MATCH (s:Entity {id: $id})-[r:RELATES_TO]-(x:Entity)
         WHERE r.validTo IS NULL AND x.validTo IS NULL
         RETURN count(r) AS c`,
        { id: s.id }
      );
      plan.push({
        source: sName,
        entityType: s.entityType,
        observationsTakenOver: added.length,
        observationsAlreadyPresent: sObs.length - added.length,
        relationsToMove: Neo4jMaintenance.num(rels[0]?.c),
      });
    }
    if (dryRun) {
      return {
        dryRun: true,
        target,
        plan,
        resultingObservations: merged.length,
        hint: 'Probelauf - nichts geaendert. Nach Bestaetigung durch den Nutzer mit dryRun: false ausfuehren.',
      };
    }

    const now = Date.now();
    const session = await this.connectionManager.getSession();
    const txc = session.beginTransaction();
    try {
      const newTargetId = await this.writeNewVersion(txc, t, merged, now);
      let moved = 0;
      for (const sName of sources) {
        const s = byName.get(sName);
        moved += await this.copyRelations(txc, s.id, newTargetId, now, t.id);
        await this.closeEntity(txc, s.id, now, { mergedInto: target });
      }
      await txc.commit();
      return { dryRun: false, target, merged: sources, relationsMoved: moved, observations: merged.length };
    } catch (e) {
      await txc.rollback();
      throw e;
    } finally {
      await session.close();
    }
  }
}
