import { describe, it, expect } from 'vitest';
import {
  projectOptions,
  machineOptions,
  checkoutOptions,
  type ProjectView,
  type ProjectLocationView,
} from '../projectChoices';

function loc(p: Partial<ProjectLocationView> & { machineId: string; path: string }): ProjectLocationView {
  return { kind: 'main', isGit: true, missing: false, ...p };
}

const alpha: ProjectView = {
  id: 'a',
  name: 'alpha',
  remoteUrl: 'github.com/acme/alpha',
  locations: [loc({ machineId: 'm1', path: '/a', lastUsedAt: 100 })],
};
const beta: ProjectView = {
  id: 'b',
  name: 'beta',
  remoteUrl: 'gitlab.com/acme/widgets',
  locations: [
    loc({ machineId: 'm1', path: '/b-wt', kind: 'worktree', lastUsedAt: 500 }),
    loc({ machineId: 'm1', path: '/b', lastUsedAt: 200 }),
    loc({ machineId: 'm2', path: '/b2', lastUsedAt: 50 }),
  ],
};

describe('projectOptions', () => {
  it('orders by most recent location use', () => {
    expect(projectOptions([alpha, beta], ['m1'], '').map((o) => o.project.id)).toEqual(['b', 'a']);
  });
  it('searches name and remote, case-insensitive', () => {
    expect(projectOptions([alpha, beta], [], 'WIDGETS').map((o) => o.project.id)).toEqual(['b']);
    expect(projectOptions([alpha, beta], [], 'alp').map((o) => o.project.id)).toEqual(['a']);
  });
  it('flags online projects', () => {
    const r = projectOptions([alpha, beta], ['m2'], '');
    expect(r.find((o) => o.project.id === 'b')?.online).toBe(true);
    expect(r.find((o) => o.project.id === 'a')?.online).toBe(false);
  });
});

describe('machineOptions', () => {
  it('preselects the only online machine', () => {
    const r = machineOptions(beta, ['m2']);
    expect(r.map((o) => [o.machineId, o.preselected])).toEqual([
      ['m2', true],
      ['m1', false],
    ]);
  });
  it('preselects nothing when several or none are online', () => {
    expect(machineOptions(beta, ['m1', 'm2']).some((o) => o.preselected)).toBe(false);
    expect(machineOptions(beta, []).some((o) => o.preselected)).toBe(false);
  });
});

describe('checkoutOptions', () => {
  it('lists main first when more than one checkout', () => {
    expect(checkoutOptions(beta, 'm1').map((l) => l.path)).toEqual(['/b', '/b-wt']);
  });
  it('is empty with a single checkout', () => {
    expect(checkoutOptions(beta, 'm2')).toEqual([]);
  });
  it('ignores missing checkouts', () => {
    const p: ProjectView = {
      ...beta,
      locations: [...beta.locations, loc({ machineId: 'm2', path: '/gone', missing: true })],
    };
    expect(checkoutOptions(p, 'm2')).toEqual([]);
  });
});
