import { expect, test } from "bun:test";
import { gioAction } from "../src/main/services/linux-eject";

/** Shortened output of `gio mount -li`. */
const listing = `Drive(0): SanDisk Ultra
  Type: GProxyDrive (GProxyVolumeMonitorUDisks2)
  can_eject=1
  Volume(0): USB STICK
    can_eject=1
    Mount(0): USB STICK -> file:///run/media/ana/USB%20STICK
      Type: GProxyMount (GProxyVolumeMonitorUDisks2)
      default_location=file:///run/media/ana/USB%20STICK
      can_unmount=1
      can_eject=1
Volume(0): Fotos -> Été
  can_eject=0
  Mount(0): Fotos -> Été -> file:///run/media/ana/Fotos%20-%3E%20%C3%89t%C3%A9
    can_unmount=1
    can_eject=0
Mount(1): System -> file:///mnt/system
  can_unmount=0
  can_eject=0
Mount(2): files on nas -> smb://nas/files/
  can_unmount=1
  can_eject=1
`;

test("ejects a drive only when the desktop says it can be ejected", () => {
  expect(gioAction(listing, "/run/media/ana/USB STICK")).toBe("--eject");
  expect(gioAction(listing, "/run/media/ana/Fotos -> Été")).toBe("--unmount");
});

test("leaves drives the desktop can't handle or doesn't list to umount", () => {
  expect(gioAction(listing, "/mnt/system")).toBeUndefined();
  expect(gioAction(listing, "/mnt/other")).toBeUndefined();
  expect(gioAction("", "/run/media/ana/USB STICK")).toBeUndefined();
});
