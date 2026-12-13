import { describe, expect, it } from "vitest";
import { buildSkipTargets, nextSkipTarget, previousSkipTarget } from "./skip-targets";

const tracks = [{ start: 0 }, { start: 300 }, { start: 1200 }];

describe("skip targets", () => {
  it("are the track starts, sorted", () => {
    expect(buildSkipTargets([{ start: 1200 }, { start: 0 }, { start: 300 }])).toEqual([0, 300, 1200]);
  });

  it("next lands on the next track start", () => {
    const targets = buildSkipTargets(tracks);
    expect(nextSkipTarget(targets, 310)).toBe(1200);
    expect(nextSkipTarget(targets, 0)).toBe(300);
    expect(nextSkipTarget(targets, 1300)).toBeNull();
  });

  it("previous restarts the current track, double press goes one further back", () => {
    const targets = buildSkipTargets(tracks);
    expect(previousSkipTarget(targets, 700, false)).toBe(300);
    expect(previousSkipTarget(targets, 700, true)).toBe(0);
    expect(previousSkipTarget(targets, 0, true)).toBe(0);
  });

  it("goes back a track when pressed within 3s of a start, however slowly", () => {
    const targets = buildSkipTargets(tracks);
    expect(previousSkipTarget(targets, 300, false)).toBe(0);
    expect(previousSkipTarget(targets, 302.5, false)).toBe(0);
    expect(previousSkipTarget(targets, 303, false)).toBe(300);
    expect(previousSkipTarget(targets, 1, false)).toBe(0);
  });
});
