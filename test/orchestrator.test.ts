import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dropVanishedOffers } from "../src/apply.ts";
import { checkOfferDate, datesInText, type Extractor, type ProposedOffer } from "../src/extract.ts";
import type { Fetcher } from "../src/fetch.ts";
import { runPipeline, type Source } from "../src/run.ts";
import type { Catalog } from "../src/schema.ts";

const TODAY = "2026-11-22";
const load = () => JSON.parse(readFileSync("test/fixtures/catalog.json", "utf8")) as Catalog;
const html = (body: string) => `<html><body>${body}</body></html>`;
const pad = " Terms and conditions apply to all offers listed on this page. ".repeat(8);

describe("end dates", () => {
  it("reads the formats Indian bank pages use", () => {
    expect(datesInText("34 days left", TODAY)).toContain("2026-12-26");
    expect(datesInText("Valid till 31st Dec 2026", TODAY)).toContain("2026-12-31");
    expect(datesInText("Offer valid until December 31, 2026", TODAY)).toContain("2026-12-31");
    expect(datesInText("Offer period: 01/11/2026 to 31/12/2026", TODAY)).toContain("2026-12-31");
    expect(datesInText("till 15 Jan'27", TODAY)).toContain("2027-01-15");
  });
  it("keeps a date the page backs, and cuts an unbacked one to a week", () => {
    const page = "Get 10% off on Myntra. Valid till 31st Dec 2026.";
    const o = { title: "x", merchantId: "myntra", issuer: "ICICI", percent: 10, validFrom: TODAY, validTo: "2026-12-31", quote: "Get 10% off on Myntra", dateQuote: "Valid till 31st Dec 2026" } as ProposedOffer;
    expect(checkOfferDate(page, o, TODAY)).toEqual({ backed: true, validTo: "2026-12-31" });
    expect(checkOfferDate(page, { ...o, dateQuote: "Valid till 31st Jan 2027", validTo: "2027-01-31" }, TODAY)).toEqual({ backed: false, validTo: "2026-11-29" });
    expect(checkOfferDate(page, { ...o, dateQuote: undefined }, TODAY).backed).toBe(false);
  });
});

describe("card sources", () => {
  it("moves on to the terms PDF/fallback when the card page doesn't state the rates", async () => {
    const c = load();
    const card = c.cards.find((x) => x.id === "sbi_pulse")!;
    const fetcher: Fetcher = async (url) => url.endsWith("/robots.txt")
      ? { status: 404, body: "", contentType: "text/plain" }
      : { status: 200, body: html(url.includes("terms") ? `<p>Earn 10 Reward Points per Rs. 100 spent on Chemist, Pharmacy, Dining and Movies.</p>${pad}` : `<p>Apply for SBI Card PULSE today.</p>${pad}`), contentType: "text/html" };
    const pages: string[] = [];
    const ext: Extractor = {
      checkCard: async (_card, _cat, text) => {
        pages.push(text.includes("Earn 10") ? "terms" : "landing");
        return text.includes("Earn 10")
          ? { checks: [{ ruleId: card.rules[0].id, status: "same", quote: "Earn 10 Reward Points per Rs. 100 spent on Chemist, Pharmacy, Dining and Movies" }], newBenefits: [] }
          : { checks: card.rules.map((r) => ({ ruleId: r.id, status: "not_found" as const, quote: "" })), newBenefits: [] };
      },
      listOffers: async () => [],
    };
    const sources: Source[] = [{ id: "sbi_pulse", kind: "card", cardId: "sbi_pulse", url: "https://sbi.example/card", fallbackUrls: ["https://sbi.example/terms.html"] }];
    const res = await runPipeline(c, sources, ext, TODAY, fetcher);
    expect(pages).toEqual(["landing", "terms"]);
    expect(res.health.sbi_pulse.usedUrl).toBe("https://sbi.example/terms.html");
    expect(res.catalog.cards.find((x) => x.id === "sbi_pulse")?.checkedOn).toBe(TODAY);
  });
});

describe("offer orchestration", () => {
  const listing = html(`<p>Myntra: Get 10% off up to Rs 500. 34 days left</p><p>Swiggy: Flat Rs 100 off. 10 days left</p>
    <p>BookMyShow: 25% off. 5 days left</p><a href="/offers/croma-sale">Croma Sale</a><a href="/offers/login">Login</a>${pad}`);
  const detail = html(`<p>Croma: 10% instant discount up to Rs 3000 on ICICI Bank Credit Cards. Offer valid till 31st Dec 2026.</p>${pad}`);
  const fetcher: Fetcher = async (url) => url.endsWith("/robots.txt")
    ? { status: 404, body: "", contentType: "text/plain" }
    : { status: 200, body: url.includes("croma") ? detail : listing, contentType: "text/html" };
  const myntra: ProposedOffer = { title: "Myntra", merchantId: "myntra", issuer: "ICICI", percent: 10, maxBenefit: 500, validFrom: TODAY, validTo: "2026-12-26", quote: "Myntra: Get 10% off up to Rs 500", dateQuote: "Rs 500. 34 days left" };
  const swiggy: ProposedOffer = { title: "Swiggy", merchantId: "swiggy", issuer: "ICICI", flat: 100, validFrom: TODAY, validTo: "2026-12-02", quote: "Swiggy: Flat Rs 100 off", dateQuote: "100 off. 10 days left" };
  const bms: ProposedOffer = { title: "BMS", merchantId: "bookmyshow", issuer: "ICICI", percent: 50, validFrom: TODAY, validTo: "2026-11-27", quote: "BookMyShow: 25% off", dateQuote: "25% off. 5 days left" };
  const croma: ProposedOffer = { title: "Croma", merchantId: "croma", issuer: "ICICI", percent: 10, maxBenefit: 3000, validFrom: TODAY, validTo: "2026-12-31", quote: "Croma: 10% instant discount up to Rs 3000 on ICICI Bank Credit Cards", dateQuote: "Offer valid till 31st Dec 2026" };

  it("extractor + recall + verifier + link scout each do their part", async () => {
    const calls: string[] = [];
    const ext: Extractor = {
      checkCard: async () => ({ checks: [], newBenefits: [] }),
      listOffers: async (_c, text) => { calls.push("extract"); return text.includes("Croma:") ? [croma] : [myntra, bms]; },
      listMissedOffers: async (_c, _t, _d, _h, found) => { calls.push(`recall(${found.length})`); return [swiggy, myntra]; },
      verifyOffers: async (_c, _t, _d, offers) => { calls.push(`verify(${offers.length})`); return offers.map((o, i) => ({ index: i, ok: o.merchantId !== "bookmyshow", reason: o.merchantId === "bookmyshow" ? "page says 25%, not 50%" : "matches" })); },
      pickOfferLinks: async (_c, links) => { calls.push(`scout(${links.length})`); return links.filter((l) => l.href.includes("croma")).map((l) => l.href); },
    };
    const c = load();
    const sources: Source[] = [{ id: "offers_icici", kind: "offers", issuer: "ICICI", url: "https://bank.example/offers", followLinks: { max: 3, pattern: "/offers/" } }];
    const res = await runPipeline(c, sources, ext, TODAY, fetcher);
    expect(calls).toEqual(["extract", "recall(2)", "verify(3)", "scout(2)", "extract", "verify(1)"]);
    const titles = res.catalog.offers.filter((o) => !o.title.startsWith("Sample:")).map((o) => o.title).sort();
    expect(titles).toEqual(["Croma", "Myntra", "Swiggy"]);
    expect(res.catalog.offers.find((o) => o.title === "Croma")?.source).toBe("https://bank.example/offers/croma-sale");
    expect(res.reportMd).toMatch(/verifier rejected offer "BMS": page says 25%/);
    expect(res.health.offers_icici.detailPages).toBe(1);
  });

  it("removes an offer whose page no longer carries it", () => {
    const c = load();
    c.offers.push({ id: "gone", title: "Old Myntra deal", merchants: ["myntra"], issuers: ["ICICI"], percent: 10, validFrom: TODAY, validTo: "2026-12-31", source: "https://bank.example/offers", quote: "Myntra: Get 15% off up to Rs 900" } as never);
    const ch = dropVanishedOffers(c, "https://bank.example/offers", "Myntra: Get 10% off up to Rs 500");
    expect(ch.map((x) => x.what)).toEqual(["offer no longer listed, removed: Old Myntra deal"]);
    expect(c.offers.some((o) => o.id === "gone")).toBe(false);
  });
});

describe("review vs live", () => {
  it("publishes safe changes and puts card-term changes in a separate review copy", async () => {
    const c = load();
    const page = `<p>Amazon Prime members can earn 3% back on purchases carried out on Amazon India</p>${pad}`;
    const fetcher: Fetcher = async (url) => url.endsWith("/robots.txt")
      ? { status: 404, body: "", contentType: "text/plain" }
      : { status: 200, body: html(page), contentType: "text/html" };
    const ext: Extractor = {
      checkCard: async () => ({ checks: [{ ruleId: "apicici_amazon", status: "changed", percent: 3, quote: "Amazon Prime members can earn 3% back on purchases carried out on Amazon India" }], newBenefits: [] }),
      listOffers: async () => [],
    };
    const res = await runPipeline(c, [{ id: "amazon_pay_icici", kind: "card", cardId: "amazon_pay_icici", url: "https://icici.example/x" }], ext, TODAY, fetcher);
    expect(res.risky).toBe(1);
    expect(res.catalog.cards.find((x) => x.id === "amazon_pay_icici")!.rules[0].percent).toBe(5);
    expect(res.reviewCatalog!.cards.find((x) => x.id === "amazon_pay_icici")!.rules[0].percent).toBe(3);
    expect(res.reviewCatalog!.version > res.catalog.version || res.reviewCatalog!.version.endsWith("-1")).toBe(true);
  });
  it("asks a second, blind read and auto-applies when it agrees", async () => {
    const c = load();
    const quote = "Amazon Prime members can earn 3% back on purchases carried out on Amazon India";
    const page = `<p>${quote}</p>${pad}`;
    const fetcher: Fetcher = async (url) => url.endsWith("/robots.txt")
      ? { status: 404, body: "", contentType: "text/plain" }
      : { status: 200, body: html(page), contentType: "text/html" };
    const seen: string[] = [];
    const ext: Extractor = {
      checkCard: async () => ({ checks: [{ ruleId: "apicici_amazon", status: "changed", percent: 3, quote }], newBenefits: [] }),
      readRule: async (_card, rule) => (seen.push(rule.id), { status: "found", percent: 3, quote }),
      listOffers: async () => [],
    };
    const res = await runPipeline(c, [{ id: "amazon_pay_icici", kind: "card", cardId: "amazon_pay_icici", url: "https://icici.example/x" }], ext, TODAY, fetcher);
    expect(seen).toEqual(["apicici_amazon"]);
    expect(res.risky).toBe(0);
    expect(res.catalog.cards.find((x) => x.id === "amazon_pay_icici")!.rules[0].percent).toBe(3);
  });
});

describe("offer safety", () => {
  const base: ProposedOffer = { title: "Flights", merchantId: "makemytrip", issuer: "ICICI", percent: 15, validFrom: TODAY, validTo: "2026-12-31", quote: "Get Up To 15% Instant Discount on flights", dateQuote: "Valid till 31st Dec 2026" };
  const page = "Get Up To 15% Instant Discount on flights. Get Up To 15% Instant Discount on flights up to Rs 3000. Valid till 31st Dec 2026. Get up to Rs 500 off on hotels.";

  it("rejects an 'up to' percentage with no cap, accepts it once the cap is known", async () => {
    const { acceptOffer } = await import("../src/extract.ts");
    expect(acceptOffer(page, base, TODAY)).toEqual({ ok: false, why: expect.stringMatching(/no cap/) });
    expect(acceptOffer(page, { ...base, maxBenefit: 3000, quote: "Get Up To 15% Instant Discount on flights up to Rs 3000" }, TODAY).ok).toBe(true);
    expect(acceptOffer(page, { ...base, percent: undefined, flat: 500, title: "Hotels", quote: "Get up to Rs 500 off on hotels" }, TODAY))
      .toEqual({ ok: false, why: expect.stringMatching(/minimum spend/) });
  });

  it("follows a link naming the merchant when an offer is missing its terms", async () => {
    const { termsLinks } = await import("../src/run.ts");
    const links = [{ href: "https://bank.example/offers/makemytrip-flight-sale", text: "Know more" }, { href: "https://bank.example/offers/croma", text: "Croma" }, { href: "https://bank.example/login", text: "Login" }];
    expect(termsLinks(load(), [base], links, new Set(), 3)).toEqual(["https://bank.example/offers/makemytrip-flight-sale"]);
    expect(termsLinks(load(), [{ ...base, maxBenefit: 3000 }], links, new Set(), 3)).toEqual([]);
  });

  it("treats the same deal under a new title as the same offer", async () => {
    const { mergeOffers } = await import("../src/apply.ts");
    const c = load();
    const page2 = "Enjoy 10% off up to INR 1,000 on Nykaa Beauty and Nykaa Fashion. Valid till 31st Dec 2026.";
    const a: ProposedOffer = { title: "Nykaa", merchantId: "nykaa", issuer: "HSBC", percent: 10, maxBenefit: 1000, validFrom: TODAY, validTo: "2026-12-31", quote: "Enjoy 10% off up to INR 1,000 on Nykaa Beauty and Nykaa Fashion", dateQuote: "Valid till 31st Dec 2026" };
    mergeOffers(c, [a], page2, "https://bank.example/o", TODAY);
    const n = c.offers.length;
    const changes = mergeOffers(c, [{ ...a, title: "Nykaa Beauty & Fashion" }], page2, "https://bank.example/o", TODAY);
    expect(c.offers.length).toBe(n);
    expect(changes.filter((x) => x.what.startsWith("new offer"))).toEqual([]);
  });
});

it("cleans out live 'up to' offers that have no cap", async () => {
  const { cleanOffers } = await import("../src/apply.ts");
  const c = load();
  c.offers.push({ id: "x", title: "Get Up To 15% Instant Discount", merchants: ["makemytrip"], issuers: ["ICICI"], percent: 15, validFrom: TODAY, validTo: "2026-11-29", quote: "Get Up To 15% Instant Discount" } as never);
  const ch = cleanOffers(c, TODAY, false);
  expect(c.offers.some((o) => o.id === "x")).toBe(false);
  expect(ch.some((x) => /no cap/.test(x.what))).toBe(true);
});

describe("more sources", () => {
  it("picks the newest sitemap offer pages for merchants we track", async () => {
    const { pickFromSitemap } = await import("../src/run.ts");
    const urls = [
      { loc: "https://bank.example/offers/myntra-fashion-sale", lastmod: "2026-11-20" },
      { loc: "https://bank.example/offers/tax-buddy-discount", lastmod: "2026-11-21" },
      { loc: "https://bank.example/offers/swiggy-weekend", lastmod: "2026-11-01" },
      { loc: "https://bank.example/offers/get-12-percent-discount-on-booking-flights-at-ixigo", lastmod: "2026-11-22" },
      { loc: "https://bank.example/personal/myntra-card", lastmod: "2026-11-22" },
    ];
    expect(pickFromSitemap(load(), urls, "/offers/", 2)).toEqual([
      "https://bank.example/offers/get-12-percent-discount-on-booking-flights-at-ixigo",
      "https://bank.example/offers/myntra-fashion-sale",
    ]);
  });

  it("replaces a capless offer with its capped version and merges duplicates", async () => {
    const { cleanOffers } = await import("../src/apply.ts");
    const c = load();
    c.offers = [
      { id: "a", title: "Tata CLiQ 10%", merchants: ["tata_cliq"], issuers: ["ICICI"], percent: 10, validFrom: TODAY, validTo: "2026-12-31" },
      { id: "b", title: "10% off at Tata CLiQ up to Rs 1,500", merchants: ["tata_cliq"], issuers: ["ICICI"], percent: 10, maxBenefit: 1500, validFrom: TODAY, validTo: "2026-12-31" },
      { id: "c", title: "Same, reworded", merchants: ["tata_cliq"], issuers: ["ICICI"], percent: 10, maxBenefit: 1500, minTxn: 3000, validFrom: TODAY, validTo: "2026-12-31" },
    ] as never;
    cleanOffers(c, TODAY, false);
    expect(c.offers.map((o) => o.id)).toEqual(["c"]);
  });

  it("writes card exclusions into the catalog", async () => {
    const { mergeOffers } = await import("../src/apply.ts");
    const c = load();
    const page = "Get 12% discount up to Rs 1,500 on ixigo flights. Not valid on Amazon Pay ICICI Bank Credit Card. Valid till 31st Dec 2026.";
    mergeOffers(c, [{ title: "ixigo", merchantId: "ixigo", issuer: "ICICI", excludeCardIds: ["amazon_pay_icici"], percent: 12, maxBenefit: 1500, validFrom: TODAY, validTo: "2026-12-31",
      quote: "Get 12% discount up to Rs 1,500 on ixigo flights", dateQuote: "Valid till 31st Dec 2026" }], page, "https://bank.example/ixigo", TODAY);
    expect(c.offers.find((o) => o.merchants[0] === "ixigo" && o.percent === 12)?.excludeCards).toEqual(["amazon_pay_icici"]);
  });

  it("rejects single-product, e-voucher, unconstrained high-flat, and dead offers", async () => {
    const { acceptOffer } = await import("../src/extract.ts");
    const { cleanOffers } = await import("../src/apply.ts");
    const { validateCatalog } = await import("../src/schema.ts");

    const iphonePage = "Get Flat Rs 4,000 discount on Apple iPhone 17 Pro with HDFC Credit Cards. Valid till 31 Dec 2026.";
    expect(acceptOffer(iphonePage, {
      title: "Flat ₹4,000 off on iPhone 17 Pro", merchantId: "croma", issuer: "HDFC", flat: 4000,
      validFrom: TODAY, validTo: "2026-12-31", quote: "Get Flat Rs 4,000 discount on Apple iPhone 17 Pro with HDFC Credit Cards",
    }, TODAY).ok).toBe(false);

    const voucherPage = "Get 5% Cashback on e-voucher purchase on Blinkit. Valid till 31 Dec 2026.";
    expect(acceptOffer(voucherPage, {
      title: "5% Cashback on e-voucher purchase", merchantId: "blinkit", issuer: "HDFC", percent: 5,
      validFrom: TODAY, validTo: "2026-12-31", quote: "Get 5% Cashback on e-voucher purchase on Blinkit",
    }, TODAY).ok).toBe(false);

    const highFlatPage = "Get Flat Rs 2,000 off at Croma. Valid till 31 Dec 2026.";
    expect(acceptOffer(highFlatPage, {
      title: "Flat Rs 2,000 off at Croma", merchantId: "croma", issuer: "HDFC", flat: 2000,
      validFrom: TODAY, validTo: "2026-12-31", quote: "Get Flat Rs 2,000 off at Croma",
    }, TODAY).ok).toBe(false);

    const c = load();
    const hdfcIds = c.cards.filter((x) => x.issuer === "HDFC").map((x) => x.id);
    c.offers = [
      { id: "iphone_o", title: "Flat ₹4,000 off on iPhone 17 Pro", merchants: ["croma"], issuers: ["HDFC"], flat: 4000, validFrom: TODAY, validTo: "2026-12-31" },
      { id: "evoucher_o", title: "5% Cashback on e-voucher purchase", merchants: ["blinkit"], issuers: ["HDFC"], percent: 5, validFrom: TODAY, validTo: "2026-12-31" },
      { id: "dead_o", title: "10% off on EaseMyTrip", merchants: ["easemytrip"], issuers: ["HDFC"], excludeCards: hdfcIds, percent: 10, maxBenefit: 500, validFrom: TODAY, validTo: "2026-12-31" },
    ] as never;
    expect(validateCatalog(c).problems.length).toBeGreaterThan(0);
    cleanOffers(c, TODAY, false);
    expect(c.offers).toEqual([]);
  });
});
