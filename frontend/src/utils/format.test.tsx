import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { FormatNode, MAX_FORMAT_LENGTH, parseFormatting, renderFormatted, stripFormatting } from "./format";

const t = (text: string): FormatNode => ({ type: "text", text });
const html = (text: string) => renderToStaticMarkup(<>{renderFormatted(text)}</>);

describe("parseFormatting - basic styles", () => {
  it("returns a single text node for plain text", () => {
    expect(parseFormatting("привіт, як справи?")).toEqual([t("привіт, як справи?")]);
  });

  it("returns nothing for an empty string", () => {
    expect(parseFormatting("")).toEqual([]);
  });

  it.each([
    ["**жирний**", "bold"],
    ["__курсив__", "italic"],
    ["_курсив_", "italic"],
    ["~~закреслений~~", "strike"],
    ["||спойлер||", "spoiler"],
  ] as const)("parses %s as %s", (src, type) => {
    const inner = src.replace(/[*_~|]/g, "");
    expect(parseFormatting(`a ${src} b`)).toEqual([t("a "), { type, children: [t(inner)] }, t(" b")]);
  });

  it("parses inline code", () => {
    expect(parseFormatting("run `npm test` now")).toEqual([t("run "), { type: "code", text: "npm test" }, t(" now")]);
  });

  it("parses a multiline code block preserving whitespace", () => {
    const src = "look:\n```\nif (x) {\n    return  1;\n}\n```\ndone";
    expect(parseFormatting(src)).toEqual([
      t("look:\n"),
      { type: "pre", text: "if (x) {\n    return  1;\n}" },
      t("\ndone"),
    ]);
  });

  it("picks up a language tag on the first line of a code block", () => {
    expect(parseFormatting("```ts\nconst a = 1;\n```")).toEqual([{ type: "pre", text: "const a = 1;", lang: "ts" }]);
  });

  it("does not treat a one-line code block's content as a language", () => {
    expect(parseFormatting("```hello```")).toEqual([{ type: "pre", text: "hello" }]);
  });

  it("allows intraword bold/strike like Telegram", () => {
    expect(parseFormatting("су**пер**")).toEqual([t("су"), { type: "bold", children: [t("пер")] }]);
  });
});

describe("parseFormatting - nesting", () => {
  it("nests different styles", () => {
    expect(parseFormatting("**bold __both__**")).toEqual([
      { type: "bold", children: [t("bold "), { type: "italic", children: [t("both")] }] },
    ]);
  });

  it("nests a link inside bold", () => {
    expect(parseFormatting("**https://example.com**")).toEqual([
      { type: "bold", children: [{ type: "link", text: "https://example.com", href: "https://example.com" }] },
    ]);
  });

  it("nests a mention inside italic and spoiler", () => {
    expect(parseFormatting("__@ivan__ ||@petro||")).toEqual([
      { type: "italic", children: [{ type: "mention", text: "@ivan" }] },
      t(" "),
      { type: "spoiler", children: [{ type: "mention", text: "@petro" }] },
    ]);
  });

  it("nests a link inside strike and spoiler", () => {
    const link = { type: "link", text: "www.site.ua", href: "https://www.site.ua" };
    expect(parseFormatting("~~www.site.ua~~ ||www.site.ua||")).toEqual([
      { type: "strike", children: [link] },
      t(" "),
      { type: "spoiler", children: [link] },
    ]);
  });

  it("keeps inline code inside bold", () => {
    expect(parseFormatting("**use `x`**")).toEqual([
      { type: "bold", children: [t("use "), { type: "code", text: "x" }] },
    ]);
  });
});

describe("parseFormatting - literal / unmatched", () => {
  it.each(["**без пари", "пари без**", "a ~~ b", "x || y", "2 * 3 ** 4", "****", "__", "``", "``````"])(
    "keeps %s literal",
    (src) => {
      expect(parseFormatting(src)).toEqual([t(src)]);
    }
  );

  it("does not open on a marker followed by a space", () => {
    expect(parseFormatting("** not bold**")).toEqual([t("** not bold**")]);
  });

  it("does not close on a marker preceded by a space", () => {
    expect(parseFormatting("**not bold **")).toEqual([t("**not bold **")]);
  });

  it("renders a leftover marker literally next to a matched pair", () => {
    expect(parseFormatting("**a** b**")).toEqual([{ type: "bold", children: [t("a")] }, t(" b**")]);
  });

  it("leaves an unclosed code block literal", () => {
    expect(parseFormatting("```code without end")).toEqual([t("```code without end")]);
  });
});

describe("parseFormatting - underscores", () => {
  it.each(["snake_case_name", "my_var and other_var", "some__thing__else", "file_name_v2.txt", "a_b_c_d"])(
    "keeps %s literal",
    (src) => {
      expect(parseFormatting(src)).toEqual([t(src)]);
    }
  );

  it("allows underscores inside a single-underscore italic span", () => {
    expect(parseFormatting("_snake_case_")).toEqual([{ type: "italic", children: [t("snake_case")] }]);
  });

  it("works with Cyrillic word boundaries", () => {
    expect(parseFormatting("слово_інше_слово")).toEqual([t("слово_інше_слово")]);
    expect(parseFormatting("це _дуже_ важливо")).toEqual([
      t("це "),
      { type: "italic", children: [t("дуже")] },
      t(" важливо"),
    ]);
  });

  it("keeps underscores inside usernames", () => {
    expect(parseFormatting("hi @ivan_petrenko_ua!")).toEqual([
      t("hi "),
      { type: "mention", text: "@ivan_petrenko_ua" },
      t("!"),
    ]);
  });
});

describe("parseFormatting - URLs and code", () => {
  it("does not parse markers inside a URL", () => {
    expect(parseFormatting("see https://x.com/a__b__c")).toEqual([
      t("see "),
      { type: "link", text: "https://x.com/a__b__c", href: "https://x.com/a__b__c" },
    ]);
  });

  it("does not parse spoiler/strike markers inside a URL", () => {
    const url = "https://x.com/?q=a||b~~c**d";
    expect(parseFormatting(url)).toEqual([{ type: "link", text: url, href: url }]);
  });

  it("does not turn a URL inside inline code into a link", () => {
    expect(parseFormatting("`https://example.com`")).toEqual([{ type: "code", text: "https://example.com" }]);
  });

  it("does not turn a URL inside a code block into a link", () => {
    expect(parseFormatting("```\ncurl https://api.x.com/v1\n```")).toEqual([
      { type: "pre", text: "curl https://api.x.com/v1" },
    ]);
  });

  it("does not format markers inside code", () => {
    expect(parseFormatting("`**not bold** a_b_`")).toEqual([{ type: "code", text: "**not bold** a_b_" }]);
  });

  it("still strips trailing punctuation from URLs", () => {
    expect(parseFormatting("go to www.example.com.")).toEqual([
      t("go to "),
      { type: "link", text: "www.example.com", href: "https://www.example.com" },
      t("."),
    ]);
  });

  it("does not treat the domain of an e-mail as a mention", () => {
    expect(parseFormatting("пиши на ivan@gmail.com")).toEqual([t("пиши на ivan@gmail.com")]);
  });

  it("does not linkify javascript: or other schemes", () => {
    expect(parseFormatting("javascript:alert(1)")).toEqual([t("javascript:alert(1)")]);
  });
});

describe("stripFormatting", () => {
  it("removes markers", () => {
    expect(stripFormatting("**жирний** і __курсив__ і ~~ні~~ і `код`")).toBe("жирний і курсив і ні і код");
  });

  it("keeps unmatched markers and snake_case", () => {
    expect(stripFormatting("2 ** 3 my_var")).toBe("2 ** 3 my_var");
  });

  it("keeps URLs intact", () => {
    expect(stripFormatting("**https://x.com/a__b__c**")).toBe("https://x.com/a__b__c");
  });

  it("masks spoilers by default and reveals them on request", () => {
    expect(stripFormatting("кінець: ||він помре||")).toBe("кінець: ░░░░░░░░░");
    expect(stripFormatting("||так||")).toBe("░░░");
    expect(stripFormatting("||він помре||", { hideSpoilers: false })).toBe("він помре");
  });

  it("flattens code blocks to their content", () => {
    expect(stripFormatting("```js\nlet a = 1;\n```")).toBe("let a = 1;");
  });
});

describe("renderFormatted", () => {
  it("returns the original string when there is nothing to format", () => {
    expect(renderFormatted("просто текст")).toBe("просто текст");
    expect(renderFormatted("")).toBe("");
  });

  it("renders styles as semantic elements", () => {
    expect(html("**b** __i__ ~~s~~ `c`")).toBe(
      '<strong class="fmt-bold">b</strong> <em class="fmt-italic">i</em> <s class="fmt-strike">s</s> <code class="fmt-code">c</code>'
    );
  });

  it("renders a code block with a language label", () => {
    expect(html("```py\nprint(1)\n```")).toBe(
      '<pre class="fmt-pre" data-lang="py"><span class="fmt-pre-lang">py</span><code>print(1)</code></pre>'
    );
  });

  it("renders a hidden, focusable spoiler", () => {
    const out = html("||секрет||");
    expect(out).toContain('class="fmt-spoiler"');
    expect(out).toContain('role="button"');
    expect(out).toContain('aria-expanded="false"');
    expect(out).toContain("секрет");
  });

  it("renders links and mentions inside formatting", () => {
    expect(html("**@ivan https://a.ua**")).toBe(
      '<strong class="fmt-bold"><span class="mention">@ivan</span> ' +
        '<a class="message-link" href="https://a.ua" target="_blank" rel="noopener noreferrer">https://a.ua</a></strong>'
    );
  });

  it("escapes HTML instead of injecting it", () => {
    const out = html('**<img src=x onerror="alert(1)">** `<script>alert(1)</script>`');
    expect(out).not.toContain("<img");
    expect(out).not.toContain("<script>");
    expect(out).toContain("&lt;img");
    expect(out).toContain("&lt;script&gt;");
  });

  it("does not let a crafted URL break out of the href attribute", () => {
    const out = html('https://x.com/"onmouseover="alert(1)');
    expect(out).not.toMatch(/href="[^"]*"onmouseover/);
  });
});

describe("parseFormatting - robustness", () => {
  it("handles many unmatched markers quickly", () => {
    const src = "**a ~~b ||c __d ".repeat(300);
    const started = Date.now();
    const out = parseFormatting(src);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(stripFormatting(src)).toBe(src);
    expect(out.length).toBeGreaterThan(0);
  });

  it("keeps newlines in plain text", () => {
    expect(parseFormatting("рядок 1\n**рядок 2**")).toEqual([
      t("рядок 1\n"),
      { type: "bold", children: [t("рядок 2")] },
    ]);
  });
});

describe("parseFormatting - performance (pathological input)", () => {
  // Inputs just under the formatting cap that used to be quadratic: the URL
  // trailing-punctuation trim and the opener -> closer search.
  const LIMIT_MS = 50;
  const fill = (unit: string, prefix = "", suffix = "") =>
    prefix + unit.repeat(Math.floor((MAX_FORMAT_LENGTH - prefix.length - suffix.length) / unit.length)) + suffix;

  const cases: [string, string][] = [
    ["URL followed by a long run of dots", fill(".", "https://x.com/", "a")],
    ["URL ending in a long run of trailing punctuation", fill(".", "https://x.com/a")],
    ["URL ending in a long run of closing markers", fill("*_", "https://x.com/a")],
    ["unmatched bold openers", fill("**a ")],
    ["unmatched mixed openers", fill("**a ~~b ||c __d _e ")],
    ["a wall of spoiler markers", fill("||")],
    ["a wall of underscores", fill("_")],
    ["openers with a single closer at the very end", fill("**a ", "", "b**")],
    ["many tiny pairs", fill("**a** ")],
    ["backticks", fill("`")],
    ["unterminated code block openers", fill("``` a ")],
    ["deep nesting", "**a __b ~~c ||d ".repeat(150) + " e|| f~~ g__ h**".repeat(150)],
    ["many mentions and urls", fill("@ivan_x https://a.b/c ")],
  ];

  it.each(cases)("%s parses in under 50ms", (_name, src) => {
    expect(src.length).toBeLessThanOrEqual(MAX_FORMAT_LENGTH);
    parseFormatting(src.slice(0, 200)); // warm up the JIT
    const started = performance.now();
    parseFormatting(src);
    stripFormatting(src);
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  });

  it("returns text over the cap as-is, without parsing", () => {
    const src = "**a** ".repeat(20000);
    const started = performance.now();
    expect(parseFormatting(src)).toEqual([t(src)]);
    expect(performance.now() - started).toBeLessThan(LIMIT_MS);
  });

  it("still trims a long run of trailing punctuation off a URL", () => {
    const src = "https://x.com/a" + ".".repeat(1000);
    expect(parseFormatting(src)).toEqual([
      { type: "link", text: "https://x.com/a", href: "https://x.com/a" },
      t(".".repeat(1000)),
    ]);
  });

  it("pairs each opener with its nearest closer, as before", () => {
    // the second `**` can't close (space before it) and finds no closer
    // inside the outer pair, so it stays literal
    expect(parseFormatting("**a **b** c**")).toEqual([{ type: "bold", children: [t("a **b")] }, t(" c**")]);
  });
});

describe("parseFormatting - untrusted input", () => {
  it.each([undefined, null, 5, {}, ["**a**"]])("treats non-string %j as empty", (v) => {
    expect(parseFormatting(v as unknown as string)).toEqual([]);
    expect(stripFormatting(v as unknown as string)).toBe("");
    expect(renderFormatted(v as unknown as string)).toBeNull();
  });
});

describe("spoiler accessibility", () => {
  it("renders a labelled, collapsed toggle", () => {
    const out = html("||таємниця||");
    expect(out).toContain('role="button"');
    expect(out).toContain('aria-expanded="false"');
    expect(out).toContain('aria-label="Спойлер - натисни, щоб показати"');
  });
});
