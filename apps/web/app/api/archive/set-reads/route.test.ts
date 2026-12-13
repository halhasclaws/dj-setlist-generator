import { beforeEach, describe, expect, it, vi } from "vitest";

const getSessionActor = vi.fn();
const countUnreadNewSets = vi.fn();
const setNewSetsRead = vi.fn();

vi.mock("@/lib/auth/session", () => ({ getSessionActor }));
vi.mock("@/lib/archive/new-sets.server", () => ({
  countUnreadNewSets,
  MAX_MARK_READ_SET_IDS: 500,
  setNewSetsRead,
}));

const SET = "4e1b45fc-1a38-4bfd-8831-5b7e98fb2c99";
const OTHER = "0c2a6d55-7f3b-4c5e-9a5d-1f1c2b3d4e5f";
const put = (body: unknown, contentType = "application/json") =>
  new Request("http://localhost/api/archive/set-reads", {
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": contentType },
    method: "PUT",
  });

describe("/api/archive/set-reads (new-sets inbox)", () => {
  beforeEach(() => {
    getSessionActor.mockReset();
    countUnreadNewSets.mockReset();
    setNewSetsRead.mockReset();
  });

  it("requires a signed-in session to read or write", async () => {
    getSessionActor.mockResolvedValue(null);
    const { GET, PUT } = await import("./route");
    expect((await GET()).status).toBe(401);
    expect((await PUT(put({ setIds: [SET] }))).status).toBe(401);
    expect(countUnreadNewSets).not.toHaveBeenCalled();
    expect(setNewSetsRead).not.toHaveBeenCalled();
  });

  it("returns the viewer's unread count, never cached", async () => {
    getSessionActor.mockResolvedValue({ userId: "user-1" });
    countUnreadNewSets.mockResolvedValue(7);
    const { GET } = await import("./route");
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ unreadCount: 7 });
    expect(countUnreadNewSets).toHaveBeenCalledWith("user-1");
  });

  it("marks one or many sets read, and unread when asked", async () => {
    getSessionActor.mockResolvedValue({ userId: "user-1" });
    setNewSetsRead.mockImplementation(async (_user: string, ids: string[]) => ids);
    const { PUT } = await import("./route");

    const one = await PUT(put({ setIds: [SET] }));
    expect(await one.json()).toEqual({ read: true, setIds: [SET] });
    expect(setNewSetsRead).toHaveBeenLastCalledWith("user-1", [SET], true);

    const many = await PUT(put({ read: false, setIds: [SET, OTHER] }));
    expect(await many.json()).toEqual({ read: false, setIds: [SET, OTHER] });
    expect(setNewSetsRead).toHaveBeenLastCalledWith("user-1", [SET, OTHER], false);
  });

  it("does not reveal sets the viewer can't read", async () => {
    getSessionActor.mockResolvedValue({ userId: "outsider" });
    setNewSetsRead.mockResolvedValue([]);
    const { PUT } = await import("./route");
    const response = await PUT(put({ setIds: [SET] }));
    expect(response.status).toBe(404);
  });

  it("accepts JSON bodies with valid ids only", async () => {
    getSessionActor.mockResolvedValue({ userId: "user-1" });
    const { PUT } = await import("./route");
    expect((await PUT(put("setIds=x", "application/x-www-form-urlencoded"))).status).toBe(415);
    expect((await PUT(put({ setIds: ["nope"] }))).status).toBe(400);
    expect((await PUT(put({ setIds: [] }))).status).toBe(400);
    expect(setNewSetsRead).not.toHaveBeenCalled();
  });
});
