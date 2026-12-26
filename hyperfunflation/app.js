(() => {
  "use strict";

  const CONTENT = {
    wallpapers: {
      accent: "pink",
      badge: "Wallpapers · Coming Soon",
      title: "Studio Wallpapers",
      body: "Original Hyperfunflation™ desktop and mobile wallpapers are planned for our full launch.",
      meta: "Artwork drops and collectible features are not live yet on this placeholder page."
    },
    about: {
      accent: "gold",
      badge: "About Us · Coming Soon",
      title: "Hyperfunflation™ Studio",
      body: "Mock the absurdity. Reward the player. Our studio origin story and full team roster are currently in production.",
      meta: "Check back as we roll out our first slate of playable titles."
    },
    connect: {
      accent: "cyan",
      badge: "Connect · Coming Soon",
      title: "Studio Channels",
      body: "Official community and studio contact channels will open alongside our upcoming releases.",
      meta: "No email list or signup form is collected on this coming-soon page."
    },
    "viper-island": {
      accent: "pink",
      badge: "Slots · In Development",
      title: "Viper Island Slots™",
      body: "High-voltage neon reels set behind the razor wire of Viper Island. Playable version coming soon.",
      meta: "This preview card is a placeholder while the game is in development."
    },
    "luxury-waitlist": {
      accent: "gold",
      badge: "Poker · In Development",
      title: "Luxury Waitlist: Texas Hold’em™",
      body: "Pull up a velvet chair across from Trevor at the Flex boutique table—if your purchase history qualifies. Playable version coming soon.",
      meta: "This preview card is a placeholder while the game is in development."
    },
    "glitch-revenge": {
      accent: "cyan",
      badge: "Blackjack · In Development",
      title: "Glitch’s Revenge: Blackjack™",
      body: "This time, it’s personal—and he has a mop. Threat level: unstable. Playable version coming soon.",
      meta: "This preview card is a placeholder while the game is in development."
    }
  };

  const dialog = document.getElementById("placeholder-dialog");
  if (!dialog || typeof dialog.showModal !== "function") {
    return;
  }

  const badgeEl = document.getElementById("dialog-badge");
  const titleEl = document.getElementById("dialog-title");
  const bodyEl = document.getElementById("dialog-body");
  const metaEl = document.getElementById("dialog-meta");
  let lastTrigger = null;

  function openPlaceholder(key, trigger) {
    const item = CONTENT[key];
    if (!item) return;

    lastTrigger = trigger || document.activeElement;
    dialog.dataset.accent = item.accent;
    badgeEl.textContent = item.badge;
    titleEl.textContent = item.title;
    bodyEl.textContent = item.body;
    metaEl.textContent = item.meta;

    if (!dialog.open) {
      dialog.showModal();
    }
  }

  function closeDialog() {
    if (dialog.open) {
      dialog.close();
    }
  }

  document.querySelectorAll("[data-placeholder]").forEach((el) => {
    el.addEventListener("click", (event) => {
      const key = el.getAttribute("data-placeholder");
      if (!key || !CONTENT[key]) return;
      event.preventDefault();
      openPlaceholder(key, el);
    });
  });

  dialog.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", closeDialog);
  });

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      closeDialog();
    }
  });

  dialog.addEventListener("close", () => {
    if (lastTrigger && typeof lastTrigger.focus === "function") {
      lastTrigger.focus();
    }
  });
})();