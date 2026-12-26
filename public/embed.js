/**
 * <hover-checkout url="CHECKOUT_URL"></hover-checkout>
 *
 * Puts the checkout into any web page or framework. No dependencies.
 *
 * Attributes
 *   url           checkout_url of a payment, made by your server (required)
 *   accent        color of the pay button, e.g. "#0f766e"
 *   hide-summary  leave out the shop name, amount and description
 *
 * Events (event.detail holds the data)
 *   ready       the form is shown
 *   paid        { payment, status: "succeeded" | "authorized" }
 *   failed      { payment, message }  a declined try; the customer can try again
 *   processing  { payment }           the bank has not decided yet
 *   canceled    { payment }
 *   error       { message }           the checkout could not be shown
 *
 * Events tell your page what to show. Anyone can fake them in their own browser,
 * so ship goods only after your server has checked GET /v1/payments/:id.
 */
(() => {
  if (customElements.get('hover-checkout')) return;
  const LOAD_TIMEOUT = 15000;
  const EVENTS = ['ready', 'paid', 'failed', 'processing', 'canceled', 'reopened', 'error'];

  class HoverCheckout extends HTMLElement {
    static observedAttributes = ['url', 'accent', 'hide-summary'];
    #frame;
    #url;
    #timer;
    #queued = false;

    connectedCallback() {
      window.addEventListener('message', this.#receive);
      this.#schedule();
    }
    disconnectedCallback() {
      window.removeEventListener('message', this.#receive);
      clearTimeout(this.#timer);
      this.#frame?.remove();
      this.#frame = undefined;
    }
    attributeChangedCallback(_name, before, after) {
      if (this.isConnected && before !== after) this.#schedule();
    }
    get url() {
      return this.getAttribute('url');
    }
    set url(value) {
      if (value) this.setAttribute('url', value);
      else this.removeAttribute('url');
    }

    /** Frameworks set attributes one by one; draw once. */
    #schedule() {
      if (this.#queued) return;
      this.#queued = true;
      queueMicrotask(() => {
        this.#queued = false;
        if (this.isConnected) this.#draw();
      });
    }

    #draw() {
      clearTimeout(this.#timer);
      this.#frame?.remove();
      this.#frame = undefined;
      if (!this.url) return; // set later, once the server has made the payment
      const url = URL.parse(this.url);
      if (!url || !/^https?:$/.test(url.protocol) || !/^\/pay\/[\w-]+$/.test(url.pathname) || !url.hash) return this.#fail('url must be the checkout_url of a payment');
      this.#url = url;

      const src = new URL(url);
      src.searchParams.set('embed', '1');
      if (this.hasAttribute('hide-summary')) src.searchParams.set('hide-summary', '1');
      const accent = this.getAttribute('accent')?.replace('#', '');
      if (accent) src.searchParams.set('accent', accent);

      const frame = document.createElement('iframe');
      frame.title = 'Checkout';
      frame.allow = `payment ${url.origin}; publickey-credentials-get ${url.origin}`; // Apple Pay, Google Pay, bank passkeys
      frame.style.cssText = 'display:block;width:100%;height:320px;border:0;color-scheme:light';
      frame.src = src.href;
      this.style.display ||= 'block';
      this.#frame = frame;
      this.append(frame);
      this.#timer = setTimeout(() => this.#fail(`The checkout did not load. Is ${location.origin} listed in EMBED_ORIGINS?`), LOAD_TIMEOUT);
    }

    #fail(message) {
      console.error(`hover-checkout: ${message}`);
      this.#emit('error', { message });
    }
    #emit(type, detail) {
      this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
    }

    #receive = (e) => {
      if (!this.#frame || e.source !== this.#frame.contentWindow || e.origin !== this.#url.origin || e.data?.source !== 'hover-checkout') return;
      const { source: _, type, ...detail } = e.data;
      clearTimeout(this.#timer);
      if (type === 'resize') {
        if (detail.height > 0) this.#frame.style.height = `${detail.height}px`;
      } else if (type === 'redirect') {
        // Go by way of our own full page: it keeps the secret for the customer's return.
        const next = new URL(this.#url);
        next.searchParams.set('continue', '1');
        location.assign(next.href);
      } else if (EVENTS.includes(type)) this.#emit(type, detail);
    };
  }
  customElements.define('hover-checkout', HoverCheckout);
})();
