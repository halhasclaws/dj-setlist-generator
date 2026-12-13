import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({
  env: {
    githubDispatchToken: "token",
    githubOwner: "owner",
    githubRepo: "repo",
    githubWorkflowRef: "main",
    githubWorkflowDiscoverArtist: "discover-artist.yml",
    deploymentTarget: "production",
  },
}));

import { dispatchDiscoverArtistWorkflow } from "./workflows";

const sentInputs = (fetchMock: ReturnType<typeof vi.fn>) =>
  JSON.parse(String(fetchMock.mock.calls[0][1].body)).inputs;

describe("dispatchDiscoverArtistWorkflow", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("tells the workflow when an admin made the submission", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await dispatchDiscoverArtistWorkflow("s1", true);
    expect(sentInputs(fetchMock)).toEqual({ submission_id: "s1", requester_is_admin: "true", deployment_target: "production" });
  });

  it("defaults to not an admin", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await dispatchDiscoverArtistWorkflow("s2");
    expect(sentInputs(fetchMock).requester_is_admin).toBe("false");
  });
});
