/**
 * Builds the text that is embedded for an entity. Name and type are included so
 * that searches for concrete names (e.g. "Wohnung 152") match the entity itself.
 * Same format as EmbeddingJobManager._prepareEntityText.
 */
export function buildEntityEmbeddingText(
  name: string,
  entityType: string | null | undefined,
  observations: unknown
): string {
  let obs: unknown = observations;
  if (typeof obs === 'string') {
    try {
      obs = JSON.parse(obs);
    } catch {
      obs = [obs];
    }
  }
  const list = Array.isArray(obs) ? obs.map((o) => String(o)) : obs ? [String(obs)] : [];
  const lines = [`Name: ${name}`, `Type: ${entityType ?? ''}`, 'Observations:'];
  if (list.length > 0) {
    lines.push(...list.map((o) => `- ${o}`));
  } else {
    lines.push('(No observations)');
  }
  return lines.join('\n');
}
