// Prototype-only demo catalog and interactions. Not production code.
const ART = {
  watch: `<circle cx="100" cy="100" r="46"/><circle cx="100" cy="100" r="38"/><path d="M100 70v30l18 12"/><path d="M84 56l4-30h24l4 30M84 144l4 30h24l4-30"/><circle cx="148" cy="100" r="3"/>`,
  bag: `<path d="M40 82h120l-10 86H50z"/><path d="M72 82c0-26 12-40 28-40s28 14 28 40"/><path d="M40 104h120"/><rect x="92" y="98" width="16" height="12"/>`,
  bottle: `<rect x="62" y="74" width="76" height="98" rx="4"/><rect x="84" y="44" width="32" height="30"/><rect x="78" y="30" width="44" height="14"/><path d="M76 112h48M76 120h48"/>`,
  glass: `<path d="M56 60h36l-4 100H60zM108 60h36l-4 100h-28z"/><path d="M58 82h32M110 82h32"/>`,
  bracelet: `<ellipse cx="100" cy="104" rx="58" ry="34"/><ellipse cx="100" cy="104" rx="48" ry="26"/><path d="M52 92l10 6M70 78l6 8M94 72l2 8M120 74l-2 8M142 82l-6 7"/>`,
  scarf: `<path d="M60 40c40 20 40 60 80 60s20 70-20 70-60-40-60-80 0-50 0-50z"/><path d="M80 60c20 20 30 40 50 40"/>`,
};
const PRODUCTS = [
  { sku: "MBT-WAT-0001", title: "Meridian Automatic, 40mm Champagne Dial", vendor: "Maison Meridian", category: "Watches", material: "Steel", price: 549, art: "watch", badge: "New", tone: "#2A2620" },
  { sku: "MBT-WAT-0002", title: "Nocturne Dress Watch, 38mm", vendor: "Maison Meridian", category: "Watches", material: "Gold-tone", price: 895, art: "watch", tone: "#1F1F22" },
  { sku: "MBT-LTH-0001", title: "Atelier Full-Grain Weekender", vendor: "Atelier Noir", category: "Leather Goods", material: "Leather", price: 425, art: "bag", tone: "#2B231C" },
  { sku: "MBT-LTH-0002", title: "Petite Structured Tote", vendor: "Atelier Noir", category: "Leather Goods", material: "Leather", price: 310, compare: 380, art: "bag", badge: "Private sale", tone: "#23201E" },
  { sku: "MBT-FRG-0001", title: "Noir Amber Eau de Parfum, 100ml", vendor: "Maison Ambre", category: "Fragrance", material: "Glass", price: 165, art: "bottle", soldOut: true, tone: "#1E1B17" },
  { sku: "MBT-FRG-0002", title: "Vetiver Blanc Eau de Parfum, 50ml", vendor: "Maison Ambre", category: "Fragrance", material: "Glass", price: 120, art: "bottle", tone: "#262422" },
  { sku: "MBT-HOM-0001", title: "Gilded Rim Crystal Tumblers, Set of 4", vendor: "Casa Lumen", category: "Home", material: "Crystal", price: 120, art: "glass", tone: "#22211F" },
  { sku: "MBT-JWL-0001", title: "Vermeil Link Bracelet", vendor: "Orafo", category: "Jewelry", material: "Gold-tone", price: 99, art: "bracelet", badge: "New", tone: "#29241C" },
  { sku: "MBT-ACC-0001", title: "Silk Twill Carré, Champagne", vendor: "Atelier Noir", category: "Accessories", material: "Silk", price: 185, art: "scarf", tone: "#24211D" },
];
const money = (n) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);
const art = (key, tone) => `<svg viewBox="0 0 200 200" role="img" aria-hidden="true" style="background:radial-gradient(circle at 50% 45%, ${tone} 0%, #141416 75%)"><g fill="none" stroke="#C9A96E" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${ART[key]}</g></svg>`;
const card = (p) => `
  <a class="mbt-card" href="product.html?sku=${p.sku}">
    <div class="mbt-card__media">${art(p.art, p.tone)}${p.soldOut ? '<span class="mbt-card__badge mbt-badge mbt-badge--dark">Sold out</span>' : p.badge ? `<span class="mbt-card__badge mbt-badge mbt-badge--dark">${p.badge}</span>` : ""}</div>
    <div class="mbt-card__body"><p class="mbt-card__vendor">${p.vendor}</p><h3 class="mbt-card__title">${p.title}</h3>
    <p class="mbt-price"><span>${money(p.price)}</span>${p.compare ? `<s>${money(p.compare)}</s>` : ""}</p></div>
  </a>`;
const cart = { get: () => JSON.parse(sessionStorage.getItem("mbt-cart") || "[]"), set: (c) => { sessionStorage.setItem("mbt-cart", JSON.stringify(c)); updateCount(); } };
function updateCount() { const n = cart.get().reduce((s, i) => s + i.qty, 0); document.querySelectorAll("[data-cart-count]").forEach((el) => { el.textContent = n; el.hidden = n === 0; }); }
document.addEventListener("DOMContentLoaded", () => {
  updateCount();
  document.querySelectorAll("[data-grid]").forEach((el) => { const n = Number(el.dataset.grid) || 4; el.innerHTML = PRODUCTS.filter((p) => !p.soldOut).slice(0, n).map(card).join(""); });
  document.querySelectorAll("[data-art]").forEach((el) => (el.innerHTML = art(el.dataset.art, el.dataset.tone || "#24211D")));
  document.querySelector("[data-nav-toggle]")?.addEventListener("click", (e) => { const nav = document.getElementById("SiteNav"); const open = nav.classList.toggle("is-open"); e.currentTarget.setAttribute("aria-expanded", open); });
});
window.MBT = { PRODUCTS, card, art, money, cart };
