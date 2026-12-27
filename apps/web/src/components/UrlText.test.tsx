// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";
import {
  misleadingText,
  openable,
  shortUrl,
  siteOf,
  TextWithUrls,
} from "./UrlText";

const LONG =
  "https://www.example-supermarket.co.th/en/promotions/weekly-deals/fresh-produce?utm_source=newsletter&ref=abcdef0123456789";

describe("shortUrl", () => {
  it("keeps the whole host and the start of the path", () => {
    expect(shortUrl(LONG)).toBe("example-supermarket.co.th/en/promotions/…");
  });

  it("leaves a short address alone", () => {
    expect(shortUrl("https://example.com/leaflet.pdf")).toBeNull();
    expect(shortUrl("not a url")).toBeNull();
  });

  it("never cuts a long host", () => {
    const host = "a-very-long-subdomain.of.some-phishy-looking-domain.example";
    expect(shortUrl(`https://${host}/${"x".repeat(60)}`)).toContain(host);
  });
});

describe("TextWithUrls", () => {
  it("shortens addresses in plain text and keeps the words around them", () => {
    const h = renderToStaticMarkup(
      <p>
        <TextWithUrls text={`see ${LONG}, thanks`} />
      </p>,
    );
    expect(h).toContain("see ");
    expect(h).toContain("example-supermarket.co.th/en/promotions/…");
    expect(h).toContain(", thanks");
    expect(h).toContain(`title="${LONG.replace(/&/g, "&amp;")}"`);
  });
});

describe("Markdown with a long address", () => {
  it("is still no link, and still shows where it goes", () => {
    const h = renderToStaticMarkup(
      <Markdown text={`[deals](${LONG}) and ${LONG}`} />,
    );
    expect(h).not.toContain("<a ");
    expect(h).not.toContain("href");
    expect(h).toContain("deals");
    expect(
      h.match(/example-supermarket\.co\.th\/en\/promotions\/…/g),
    ).toHaveLength(2);
  });
});

describe("openable", () => {
  it("opens only http and https", () => {
    expect(openable("https://example.com")?.hostname).toBe("example.com");
    expect(openable("http://example.com")).not.toBeNull();
    expect(openable("javascript:alert(1)")).toBeNull();
    expect(openable("data:text/html,<script>")).toBeNull();
    expect(openable("mailto:a@example.com")).toBeNull();
    expect(openable("/relative")).toBeNull();
  });
});

describe("misleadingText", () => {
  it("warns when the text names another site", () => {
    expect(misleadingText("paypal.com", "https://evil.example/login")).toBe(
      "paypal.com",
    );
    expect(
      misleadingText(
        "https://www.bank.co.th/login",
        "https://bank.co.th.evil.example",
      ),
    ).toBe("bank.co.th");
  });

  it("is quiet when the text is the same site, a subdomain, or no site", () => {
    expect(
      misleadingText("example.com", "https://www.example.com/x"),
    ).toBeNull();
    expect(
      misleadingText("example.com", "https://shop.example.com"),
    ).toBeNull();
    expect(
      misleadingText("Store A promotions", "https://a.example"),
    ).toBeNull();
  });
});

describe("a link in Markdown", () => {
  it("is something to tap, never an <a>, for http and https only", () => {
    const h = renderToStaticMarkup(
      <Markdown text="[deals](https://shop.example/x) [mail](mailto:a@b.example) [x](javascript:alert(1))" />,
    );
    expect(h).not.toContain("<a ");
    expect(h).not.toContain("href");
    expect(h.match(/role="link"/g)).toHaveLength(1);
    expect(h).not.toContain("javascript");
  });
});

describe("siteOf", () => {
  it("is the end of the host that decides where a page comes from", () => {
    expect(siteOf("kasikornbank.com.login-verify.example")).toBe(
      "login-verify.example",
    );
    expect(siteOf("www.example.com")).toBe("example.com");
    expect(siteOf("online.bank.co.th")).toBe("bank.co.th");
    expect(siteOf("shop.example.co.uk")).toBe("example.co.uk");
    expect(siteOf("example.com")).toBe("example.com");
    expect(siteOf("192.168.1.10")).toBe("192.168.1.10");
  });
});
