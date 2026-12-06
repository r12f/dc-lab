import { describe, expect, it } from 'vitest';
import { abbrFromName, abbrProblem, cleanAbbr } from './abbr';
import { newDesign } from './factory';

describe('rack design abbreviation', () => {
  it('cleans input to at most 4 uppercase alphanumeric characters', () => {
    expect(cleanAbbr('gpu-x1 rack')).toBe('GPUX');
    expect(cleanAbbr('t0')).toBe('T0');
  });

  it('derives abbreviations from design names', () => {
    expect(abbrFromName('GPU Compute Rack')).toBe('GC');
    expect(abbrFromName('Network')).toBe('NETW');
    expect(abbrFromName('T0 Spine 2')).toBe('TS2');
    expect(abbrFromName('New rack design')).toBe('R');
  });

  it('validates abbreviation length and non-emptiness', () => {
    expect(abbrProblem('')).toBeTruthy();
    expect(abbrProblem('ABCDE')).toBeTruthy();
    expect(abbrProblem('CDU')).toBeUndefined();
  });

  it('assigns derived or cleaned explicit abbreviations on newDesign', () => {
    expect(newDesign('d', 'Power Rack', 'x').abbr).toBe('POWE');
    expect(newDesign('d', 'Power Rack', 'x', 'pwr').abbr).toBe('PWR');
  });
});
