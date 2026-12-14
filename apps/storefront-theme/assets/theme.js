// MBT Maison: small progressive enhancements. Everything works without JS.
(() => {
  // Mobile navigation
  const toggle = document.querySelector("[data-nav-toggle]");
  const nav = document.getElementById("SiteNav");
  toggle?.addEventListener("click", () => {
    const open = nav.classList.toggle("is-open");
    toggle.setAttribute("aria-expanded", String(open));
  });

  // Search overlay (falls back to the /search page link)
  const searchOpen = document.querySelector("[data-search-open]");
  const overlay = document.querySelector("[data-search-overlay]");
  searchOpen?.addEventListener("click", (e) => {
    if (!overlay) return;
    e.preventDefault();
    overlay.hidden = !overlay.hidden;
    if (!overlay.hidden) overlay.querySelector("input[type=search]")?.focus();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && overlay && !overlay.hidden) overlay.hidden = true; });

  // Filters and sort submit on change
  document.querySelectorAll("[data-facets-form] [data-autosubmit]").forEach((el) =>
    el.addEventListener("change", () => el.form?.requestSubmit()),
  );

  // Variant selection: map selected options to a variant id, update price and availability
  const form = document.querySelector("[data-product-form]");
  const variantsEl = document.querySelector("[data-variants]");
  if (form && variantsEl) {
    const variants = JSON.parse(variantsEl.textContent);
    const idInput = form.querySelector("[data-variant-id]");
    const addBtn = form.querySelector("[data-add-button]");
    const money = (cents) => new Intl.NumberFormat(document.documentElement.lang || "en", { style: "currency", currency: window.Shopify?.currency?.active || "USD" }).format(cents / 100);
    form.addEventListener("change", (e) => {
      if (!e.target.matches("[data-option-input]")) return;
      const selected = [1, 2, 3].map((i) => form.querySelector(`input[name="option${i}"]:checked`)?.value).filter(Boolean);
      const v = variants.find((x) => x.options.every((o, i) => o === selected[i]));
      if (!v) return;
      idInput.value = v.id;
      addBtn.disabled = !v.available;
      addBtn.textContent = v.available ? addBtn.dataset.addLabel || "Add to bag" : "Sold out";
      const price = document.querySelector("[data-product-price] .mbt-price span");
      if (price) price.textContent = money(v.price);
      const url = new URL(location.href); url.searchParams.set("variant", v.id); history.replaceState({}, "", url);
    });
  }
})();
