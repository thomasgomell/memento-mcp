/**
 * Duplicate detection shared by the create_entities guard and maintenance_report.
 * Rules: "Surname, Firstname" names match on the surname; person-like names match on
 * the surname / last word; other names need identical numbers and > 85% shared words.
 */
export interface NamedEntity {
  name: string;
  entityType: string;
}

export function findDuplicateNames(name: string, candidates: NamedEntity[]): NamedEntity[] {
  const norm = (t: string) => t.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const tokens = (t: string) =>
    new Set(
      norm(t)
        .split(/[^a-z0-9ß]+/)
        .filter((w) => w.length >= 2 && !['am', 'an', 'in', 'im', 'der', 'die', 'das', 'und', 'von', 'zu'].includes(w))
    );
  const surname = (t: string) => (t.includes(',') ? norm(t.split(',')[0]).trim() : null);
  const numbers = (set: Set<string>) => [...set].filter((w) => /\d/.test(w)).sort().join('|');
  const words = (t: string) => norm(t).split(/[^a-z0-9ß]+/).filter(Boolean);
  const ORG = ['gmbh', 'ag', 'kg', 'ohg', 'ev', 'mbh', 'bank', 'versicherung'];
  // "Person-like": no digits, 1-3 words, no company suffix (e.g. "Herr Kosslick", "Marie Wenzel")
  const personLike = (t: string) =>
    !/\d/.test(t) && words(t).length >= 1 && words(t).length <= 3 && !words(t).some((w) => ORG.includes(w));
  const newTokens = tokens(name);
  const newSurname = surname(name);
  const hits: NamedEntity[] = [];
  for (const cand of candidates) {
    const other: string = cand.name;
    if (other === name) continue;
    const ot = tokens(other);
    const otherSurname = surname(other);
    let match = false;
    // 1) Same surname ("Wodner, Frau" vs "Wodner, Marie-Luise")
    if (newSurname && otherSurname && newSurname.length >= 3) {
      match = newSurname === otherSurname;
    }
    // 2) "Surname, Firstname" vs person-like name containing the surname ("Herr Kosslick")
    if (!match && newSurname && !otherSurname && newSurname.length >= 3 && personLike(other)) {
      match = ot.has(newSurname);
    }
    if (!match && otherSurname && !newSurname && otherSurname.length >= 3 && personLike(name)) {
      match = newTokens.has(otherSurname);
    }
    // 3) Other names: same numbers (IDs, dates) and >= 80% shared words
    if (!match && !newSurname && !otherSurname && numbers(newTokens) === numbers(ot)) {
      const shared = [...newTokens].filter((w) => ot.has(w)).length;
      match = Math.min(newTokens.size, ot.size) >= 2 && shared / Math.max(newTokens.size, ot.size) > 0.85;
    }
    // 4) Two person-like names with the same last word ("Ute Kania" vs "Frau Kania")
    if (!match && !newSurname && !otherSurname && personLike(name) && personLike(other)) {
      const a = words(name).at(-1) || '';
      const b = words(other).at(-1) || '';
      match = a.length >= 3 && a === b;
    }
    if (match) hits.push({ name: other, entityType: cand.entityType });
  }
  return hits;
}
