import { describe, expect, it } from "vitest";

import { socialCardImageCandidates } from "./image";

describe("socialCardImageCandidates", () => {
  it("tries YouTube's bar-free thumbnail first, then crops the letterboxed one", () => {
    expect(socialCardImageCandidates("https://img.youtube.com/vi/cGzCWK3tIP4/hqdefault.jpg")).toEqual([
      { url: "https://i.ytimg.com/vi/cGzCWK3tIP4/maxresdefault.jpg", letterboxed: false },
      { url: "https://i.ytimg.com/vi/cGzCWK3tIP4/hqdefault.jpg", letterboxed: true },
    ]);
  });

  it("uses other artwork as is", () => {
    expect(socialCardImageCandidates("https://i.scdn.co/image/abc")).toEqual([
      { url: "https://i.scdn.co/image/abc", letterboxed: false },
    ]);
  });

  it("skips URLs it can't parse", () => {
    expect(socialCardImageCandidates("not a url")).toEqual([]);
  });
});
