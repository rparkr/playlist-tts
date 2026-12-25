import { describe, expect, it } from 'vitest';
import { groupVoices } from './phonon';

describe('groupVoices', () => {
  it('groups English by dialect, then gender, then alphabetically', () => {
    const groups = groupVoices(['Russell', 'Zoey', 'Maeve', 'Alfie', 'Spencer', 'Delia']);
    expect(groups.map((g) => g.label)).toEqual([
      'US English — Female',
      'US English — Male',
      'British English — Female',
      'British English — Male',
    ]);
    expect(groups[0].voices).toEqual(['Delia', 'Zoey']);
    expect(groups[1].voices).toEqual(['Russell']);
    expect(groups[3].voices).toEqual(['Alfie', 'Spencer']);
  });

  it('excludes character voices by default', () => {
    const groups = groupVoices(['Russell', 'Azgorath', 'Grub the Ogre']);
    const all = groups.flatMap((g) => g.voices);
    expect(all).toEqual(['Russell']);
    const withChars = groupVoices(['Russell', 'Azgorath'], { includeCharacters: true });
    expect(withChars.flatMap((g) => g.voices)).toContain('Azgorath');
  });

  it('puts unknown voices under their language label', () => {
    const groups = groupVoices(['SomeFrenchVoice', 'AnotherFrench'], {
      languages: { SomeFrenchVoice: 'fr', AnotherFrench: 'fr' },
      genders: { SomeFrenchVoice: 'female' },
    });
    expect(groups.map((g) => g.label)).toEqual(['French — Female', 'French']);
    expect(groups[0].voices).toEqual(['SomeFrenchVoice']);
    expect(groups[1].voices).toEqual(['AnotherFrench']);
  });

  it('orders female before male and ungenedered last', () => {
    const groups = groupVoices(['Easton', 'Zoey', 'Mystery'], {});
    expect(groups.map((g) => g.label)).toEqual([
      'US English — Female',
      'US English — Male',
      'Other voices',
    ]);
  });
});
