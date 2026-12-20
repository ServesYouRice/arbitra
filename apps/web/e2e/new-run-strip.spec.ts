import { expect, test } from "@playwright/test";
import { accessibilityAudit, coveredControls, guard } from "./support.js";

/**
 * New run's section strip in a real browser: a jump scrolls the section into view and gives it the focus without
 * changing the address, a depth card chosen from the keyboard is ringed whole, and the strip covers no control at
 * laptop widths and fits a phone.
 */
test.describe("New run's section strip", () => {
  test("jumps to a section, rings a depth card chosen from the keyboard, and covers nothing at any width", async ({ page, request }) => {
    const { repository } = await (await request.post("/__fixture/repositories/audit")).json() as { repository: string };
    await guard(page);
    await page.goto("/?page=new-run&from=template:subscription-audit");
    const strip = page.getByRole("navigation", { name: "sections" });
    await expect(strip.getByRole("link")).toHaveText(["1 Project", "2 How thorough", "3 Steps", "4 What to read", "5 Plan", "This computer", "Start"]);
    await page.getByLabel("project folder").fill(repository);
    // Once read: what the project reads, and the tokens the chosen depth's card gives.
    await expect(strip).toContainText(/\d+ source files? · [\d,]+ lines · ≈ .+ tokens/u);
    const address = page.url();
    await strip.getByRole("link", { name: "4 What to read" }).click();
    const read = page.locator("#read");
    await expect(read).toBeFocused();
    await expect(read.getByRole("heading", { name: "4 · What to read" })).toBeInViewport();
    expect(page.url()).toBe(address);
    await strip.getByRole("link", { name: "Start" }).click();
    await expect(page.getByRole("region", { name: "start" })).toBeFocused();

    // The arrow keys move the depth. Whether that focus shows is the browser's call (WebKit does not show it for an
    // arrow key between radios); the card follows that call, and while it shows, the card takes the ring, not its radio.
    await page.getByRole("radio", { name: "Deep" }).focus();
    await page.keyboard.press("ArrowRight");
    const ringOf = (name: string) => {
      const radio = page.getByRole("radio", { name });
      return page.locator(".lineup-card").filter({ has: radio }).evaluate((card) => {
        const input = card.querySelector("input") as HTMLInputElement;
        return { shown: input.matches(":focus-visible"), card: getComputedStyle(card).outlineStyle, radio: getComputedStyle(input).outlineStyle };
      });
    };
    const balanced = page.getByRole("radio", { name: "Balanced" });
    await expect(balanced).toBeFocused();
    await expect(balanced).toBeChecked();
    const arrowed = await ringOf("Balanced");
    expect(arrowed.card).toBe(arrowed.shown ? "solid" : "none");
    if (arrowed.shown) expect(arrowed.radio).toBe("none");
    // After a key, every browser shows the next focus.
    await page.getByRole("radio", { name: "Cheap" }).focus();
    await expect.poll(() => ringOf("Cheap")).toEqual({ shown: true, card: "solid", radio: "none" });
    expect(await accessibilityAudit(page)).toEqual([]);

    for (const width of [1100, 800]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => window.scrollTo(0, 0));
      expect(await coveredControls(page), `new run at ${width}px`).toEqual([]);
    }
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await strip.evaluate((element) => element.scrollWidth - element.clientWidth), `strip at ${width}px`).toBe(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `subscription audit at ${width}px`).toBe(0);
      const lineup = page.getByLabel("lineup", { exact: true });
      await lineup.focus();
      const focusState = await lineup.evaluate((element) => ({
        outlineStyle: getComputedStyle(element).outlineStyle,
        right: element.getBoundingClientRect().right,
        title: element.getAttribute("title"),
      }));
      expect(focusState.right, `lineup select fits at ${width}px`).toBeLessThanOrEqual(width);
      expect(focusState.title).toBeTruthy();
      expect(focusState.outlineStyle).toBe("solid");
    }
    // A Feature lineup's longer name in its select once widened a phone's page in WebKit by 33px. A page of its own:
    // this one's lineup is edited (the arrow key chose a depth), so it asks before it is left.
    const feature = await page.context().newPage();
    await feature.goto("/?page=new-run&from=template:subscription-feature-interactive");
    await expect(feature.getByRole("navigation", { name: "sections" }).getByRole("link")).toHaveText(["1 Project", "2 What to plan", "3 What to read", "This computer", "Start"]);
    for (const width of [390, 320]) {
      await feature.setViewportSize({ width, height: 844 });
      expect(await feature.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `feature lineup at ${width}px`).toBe(0);
    }
  });
});
