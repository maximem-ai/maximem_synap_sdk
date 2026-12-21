import { describe, expect, it } from 'vitest';

// In the monorepo, the originals sit at integrations/nocode. In the public mirror they
// don't, and the globs below are empty, so this check is skipped there.
const originals = import.meta.glob('../../nocode/fixtures/*.json', { eager: true, import: 'default' });
const originalCatalog = import.meta.glob('../../nocode/modules.json', { eager: true, import: 'default' });
const copies = import.meta.glob('./fixtures/*.json', { eager: true, import: 'default' });

const base = (p: string) => p.split('/').pop() as string;

describe('vendored contract copies', () => {
	const inMonorepo = Object.keys(originals).length > 0;

	it.skipIf(!inMonorepo)('test/fixtures matches integrations/nocode/fixtures', () => {
		const want = Object.fromEntries(Object.entries(originals).map(([p, v]) => [base(p), v]));
		const have = Object.fromEntries(
			Object.entries(copies)
				.filter(([p]) => base(p) !== 'modules.json')
				.map(([p, v]) => [base(p), v]),
		);
		expect(have).toEqual(want);
	});

	it.skipIf(!inMonorepo)('test/fixtures/modules.json matches integrations/nocode/modules.json', () => {
		expect(copies['./fixtures/modules.json']).toEqual(Object.values(originalCatalog)[0]);
	});
});
