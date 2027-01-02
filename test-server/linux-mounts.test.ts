import { expect, test } from "bun:test";
import { linuxVolumes, parseMounts } from "../src/main/services/linux-mounts";
import { platform } from "../src/shared/platform/platform.utils";

const root = { name: platform.systemDrive, path: "/", isRoot: true };

test("lists drives and shares, not parts of the system", () => {
  const table = [
    "/dev/nvme0n1p2 / ext4 rw,relatime 0 0",
    "proc /proc proc rw 0 0",
    "/dev/nvme0n1p1 /boot/efi vfat rw 0 0",
    "/dev/loop1 /snap/core22/1 squashfs ro 0 0",
    "Crane-0.20.0.AppImage /tmp/.mount_Crane-abc fuse.Crane-0.20.0.AppImage ro 0 0",
    "systemd-1 /mnt/nas autofs rw 0 0",
    "//nas/media /mnt/nas cifs rw 0 0",
    "/dev/sdb1 /run/media/ana/USB\\040STICK\\134x exfat rw 0 0",
    "/dev/sdc1 /media/ana/Câmera vfat rw 0 0",
    "/dev/sdd1 /mediaserver ext4 rw 0 0",
    "",
  ].join("\n");
  expect(parseMounts(table)).toEqual([
    root,
    { name: "Câmera", path: "/media/ana/Câmera", isRoot: false, removable: true },
    { name: "nas", path: "/mnt/nas", isRoot: false },
    { name: "USB STICK\\x", path: "/run/media/ana/USB STICK\\x", isRoot: false, removable: true },
  ]);
});

test("the system's own file system is always listed", () => {
  expect(parseMounts("")).toEqual([root]);
});

test.if(process.platform === "linux")("lists this computer's drives", async () => {
  const volumes = await linuxVolumes();
  expect(volumes[0]).toEqual(root);
  expect(volumes.filter((volume) => volume.isRoot)).toHaveLength(1);
});
