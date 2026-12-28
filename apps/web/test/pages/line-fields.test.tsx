// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MoreOptions } from "../../src/pages/new-run/MoreOptions.js";

afterEach(cleanup);

function options(exclude: readonly string[], edit: () => void) {
  return <MoreOptions draft={{ scope: { exclude } }} edit={edit} setDraft={vi.fn()} listing={null} recommendedLimit={null} onUseLimit={vi.fn()} onImport={vi.fn()} />;
}

for (const values of [["dist "], ["dist\r"], ["dist", ""]]) {
  it.each(["mount", "update"])("shows " + JSON.stringify(values) + " on %s without rewriting it", (when) => {
    const edit = vi.fn();
    const view = render(options(when === "mount" ? values : ["other"], edit));
    if (when === "update") view.rerender(options(values, edit));
    expect((screen.getByLabelText("left out paths") as HTMLTextAreaElement).value.trim()).toBe("dist");
    expect(edit).not.toHaveBeenCalled();
  });
}

it("keeps outside additions through typing a matching prefix until blur, then allows deletion", () => {
  const edit = vi.fn();
  const view = render(options(["manual"], edit));
  const field = screen.getByLabelText("left out paths") as HTMLTextAreaElement;
  act(() => field.focus());
  view.rerender(options(["manual", "generated", "tests", "removed"], edit));
  const type = (value: string, expected: string[] | undefined) => {
    fireEvent.change(field, { target: { value } });
    expect(edit).toHaveBeenLastCalledWith(["scope", "exclude"], expected);
    view.rerender(options(expected ?? [], edit));
    expect(field.value).toBe(value);
  };
  type("manual\n\ngenerated", ["manual", "generated", "tests", "removed"]);
  view.rerender(options(["manual", "generated", "tests"], edit));
  type("manual\n\ngenerated-more ", ["manual", "generated-more", "generated", "tests"]);
  act(() => field.blur());
  expect(field.value).toBe("manual\ngenerated-more\ngenerated\ntests");
  act(() => field.focus());
  type("generated-more\ntests", ["generated-more", "tests"]);
  type("", undefined);
});
