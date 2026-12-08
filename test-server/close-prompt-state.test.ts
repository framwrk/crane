import { expect, test } from "bun:test";
import { ClosePromptState } from "../src/main/services/close-prompt-state";

test("quit stays dominant when a close request arrives", () => {
  const prompts = new ClosePromptState();
  expect(prompts.request("quit", "quit-1")).toBe(true);
  expect(prompts.request("close", "close-1")).toBe(false);
  expect(prompts.closeId).toBeNull();
  expect(prompts.quitId).toBe("quit-1");
});

test("a quit request supersedes an open close request", () => {
  const prompts = new ClosePromptState();
  expect(prompts.request("close", "close-1")).toBe(true);
  expect(prompts.request("quit", "quit-1")).toBe(true);
  expect(prompts.closeId).toBeNull();
  expect(prompts.quitId).toBe("quit-1");
});

test("cancelling a prompt clears the stale id before the next request", () => {
  const prompts = new ClosePromptState();
  prompts.request("quit", "quit-1");
  expect(prompts.cancel("quit-1")).toBe(true);
  expect(prompts.closeId).toBeNull();
  expect(prompts.quitId).toBeNull();

  expect(prompts.request("close", "close-1")).toBe(true);
  expect(prompts.request("quit", "quit-2")).toBe(true);
  expect(prompts.cancel("close-1")).toBe(false);
  expect(prompts.quitId).toBe("quit-2");
});
