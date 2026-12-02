"use strict";
/* Figma export helper: ?s=NN sets up one prototype state on load (see states.html). */
(function () {
  const id = new URLSearchParams(location.search).get("s");
  if (!id) return;
  const freezeToast = () => clearTimeout(toastTimer);
  const product = (pid) => productById(pid);
  const modalTimerState = (label, done) => {
    clearInterval(modalTimer);
    modalTimer = null;
    const btn = document.querySelector("#modalPrimary");
    const note = document.querySelector("#timerNote");
    btn.disabled = !done;
    btn.textContent = done ? label : `${label} (7)`;
    note.hidden = false;
    note.textContent = done ? "Cool-off done. It's your call." : "Cool-off: 7 seconds to think it over.";
  };
  const fillCart = () => {
    state.cart = [];
    ["headphones", "coffee"].forEach((pid) => {
      const p = product(pid);
      state.cart.push({ id: p.id, name: p.name, price_cents: p.price_cents, category: p.category });
    });
  };
  const popup = (tab) => {
    state.popupTab = tab;
    openPopup();
  };
  const budgetForm = () => document.querySelector("#budgetForm");
  const typeIn = (sel, value) => {
    const el = document.querySelector(sel);
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const STATES = {
    "01": () => go("home"),
    "02": () => go("product", { id: "headphones" }),
    "03": () => { go("product", { id: "headphones" }); onAddToCart(product("headphones")); },
    "04": () => {
      go("product", { id: "headphones" });
      onAddToCart(product("headphones"));
      document.querySelector("#modalSecondary").click();
      freezeToast();
    },
    "05": () => go("product", { id: "tee" }),
    "06": () => { fillCart(); go("cart"); },
    "07": () => { fillCart(); go("checkout"); },
    "08": () => { fillCart(); go("checkout"); onPlaceOrder(); modalTimerState("Place order", false); },
    "09": () => { fillCart(); go("checkout"); onPlaceOrder(); modalTimerState("Place order", true); },
    "10": () => { fillCart(); go("checkout"); placeOrder(); },
    "11": () => {
      state.settings.cartTimer = true;
      go("product", { id: "headphones" });
      onAddToCart(product("headphones"));
      modalTimerState("Add to cart", false);
    },
    "12": () => popup("inbox"),
    "13": () => popup("trends"),
    "14": () => popup("budget"),
    "15": () => { popup("budget"); typeIn("#goalText", "I keep buying clothes I don't wear."); },
    "16": () => { popup("budget"); typeIn("#goalTitle", "Save for a trip in March"); typeIn("#goalText", "Spend less overall."); },
    "17": () => { popup("budget"); typeIn("#amount", ""); saveBudget(budgetForm()); },
    "18": () => { popup("budget"); document.querySelector("#cad-weekly").checked = true; },
    "19": () => { popup("budget"); saveBudget(budgetForm()); freezeToast(); },
    "20": () => popup("settings"),
    "21": () => { Object.assign(state.settings, { interruptShopping: true, interruptCheckout: true, cartTimer: true, checkoutTimer: true }); popup("settings"); },
    "22": () => { Object.assign(state.settings, { interruptShopping: false, interruptCheckout: false }); popup("settings"); },
  };

  const run = () => {
    if (!state) return setTimeout(run, 30);
    (STATES[id] || STATES["01"])();
    document.body.dataset.state = id;
  };
  run();
})();
