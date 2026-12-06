import { describe, expect, test } from "bun:test";
import { parseNobrowseVolumes } from "../src/main/services/local-fs";

const MOUNT_OUTPUT = `/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)
devfs on /dev (devfs, local, nobrowse)
/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, noatime, nobrowse)
/dev/disk3s2 on /System/Volumes/Preboot (apfs, local, journaled, nobrowse)
/dev/disk3s4 on /System/Volumes/Update (apfs, local, journaled, nobrowse)
/dev/disk5s1 on /Volumes/Recovery (apfs, local, journaled, nobrowse)
/dev/disk4s1 on /Volumes/Backup SSD (apfs, local, journaled)
//crane@nas._smb._tcp.local/share on /Volumes/media (smbfs, nodev, nosuid, mounted by crane)
`;

describe("parseNobrowseVolumes", () => {
  test("collects only /Volumes mounts marked nobrowse", () => {
    expect([...parseNobrowseVolumes(MOUNT_OUTPUT)]).toEqual(["/Volumes/Recovery"]);
  });

  test("keeps a browsable volume whose name contains spaces", () => {
    expect(parseNobrowseVolumes(MOUNT_OUTPUT).has("/Volumes/Backup SSD")).toBe(false);
  });

  test("treats an empty or unavailable mount table as hiding nothing", () => {
    expect(parseNobrowseVolumes("").size).toBe(0);
    expect(parseNobrowseVolumes("garbage without a mount point").size).toBe(0);
  });
});
