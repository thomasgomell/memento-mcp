import neo4j from 'neo4j-driver';

const driver = neo4j.driver(
  'bolt://127.0.0.1:7687',
  neo4j.auth.basic('', '')
);

async function queryGraph() {
  const session = driver.session({ database: 'vectorprivatbrain' });

  try {
    console.log('🔍 Memento MCP Knowledge Graph Contents\n');
    console.log('='.repeat(50));

    // Count entities
    const entitiesCount = await session.run('MATCH (e:Entity) RETURN count(e) as count');
    const totalEntities = entitiesCount.records[0].get('count').toNumber();
    console.log(`\n📊 Total Entities: ${totalEntities}`);

    // Count relations
    const relationsCount = await session.run('MATCH ()-[r:RELATES_TO]->() RETURN count(r) as count');
    const totalRelations = relationsCount.records[0].get('count').toNumber();
    console.log(`🔗 Total Relations: ${totalRelations}`);
    console.log('='.repeat(50));

    // Get all entities
    const entities = await session.run(`
      MATCH (e:Entity)
      RETURN e.name as name, e.entityType as type, e.observations as observations
      ORDER BY e.name
      LIMIT 100
    `);

    if (entities.records.length > 0) {
      console.log('\n📌 ENTITIES:\n');
      entities.records.forEach(record => {
        const name = record.get('name');
        const type = record.get('type');
        const observations = record.get('observations');
        console.log(`  ▸ ${name} [${type}]`);
        if (observations && Array.isArray(observations) && observations.length > 0) {
          observations.forEach((obs: string) => {
            console.log(`      • ${obs}`);
          });
        } else if (observations && typeof observations === 'string') {
          console.log(`      • ${observations}`);
        }
        console.log();
      });
    } else {
      console.log('\n  (No entities found)\n');
    }

    // Get all relations
    const relations = await session.run(`
      MATCH (from:Entity)-[r:RELATES_TO]->(to:Entity)
      RETURN from.name as from, r.relationType as type, to.name as to,
             r.strength as strength, r.confidence as confidence
      ORDER BY from.name
      LIMIT 100
    `);

    if (relations.records.length > 0) {
      console.log('🔗 RELATIONS:\n');
      relations.records.forEach(record => {
        const from = record.get('from');
        const type = record.get('type');
        const to = record.get('to');
        const strength = record.get('strength');
        const confidence = record.get('confidence');

        let info = '';
        if (strength) info += ` [strength: ${strength}]`;
        if (confidence) info += ` [confidence: ${confidence}]`;

        console.log(`  ${from} --[${type}]--> ${to}${info}`);
      });
      console.log();
    } else {
      console.log('  (No relations found)\n');
    }

    // Entity type distribution
    const types = await session.run(`
      MATCH (e:Entity)
      RETURN e.entityType as type, count(*) as count
      ORDER BY count DESC
    `);

    if (types.records.length > 0) {
      console.log('📊 ENTITY TYPES:\n');
      types.records.forEach(record => {
        const type = record.get('type');
        const count = record.get('count').toNumber();
        console.log(`  ${type}: ${count}`);
      });
      console.log();
    }

  } catch (error: any) {
    console.error('❌ Error:', error.message);
  } finally {
    await session.close();
    await driver.close();
  }
}

queryGraph();
