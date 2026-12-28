// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { UnsavedChangesDialog } from "../src/controls/UnsavedChangesDialog.js";

it("recovers both Tab directions from the body and handles Escape once while open", () => {
  const keep = vi.fn();
  const discard = vi.fn();
  const { unmount } = render(<UnsavedChangesDialog open description="Unsaved edits" onKeep={keep} onDiscard={discard} />);
  const safe = screen.getByRole("button", { name: "keep editing" });
  const destructive = screen.getByRole("button", { name: "discard changes" });
  safe.blur();
  fireEvent.keyDown(document.body, { key: "Tab" });
  expect(document.activeElement).toBe(safe);
  safe.blur();
  fireEvent.keyDown(document.body, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(destructive);
  destructive.blur();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(keep).toHaveBeenCalledOnce();
  fireEvent.keyDown(safe, { key: "Escape" });
  expect(keep).toHaveBeenCalledTimes(2);
  unmount();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(keep).toHaveBeenCalledTimes(2);
  expect(discard).not.toHaveBeenCalled();
});
