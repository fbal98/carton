// Runs in an isolated Chromium world. Only return design data from the source page.
export function captureDOM({ selector, tags, attributes, prefix }) {
  const root = selector
    ? document.querySelector(selector)
    : document.documentElement;
  if (!root) throw new Error("The capture element disappeared");
  const allowed = new Set(tags),
    svgAttributes = new Set(attributes);
  const ignored = new Set([
    "head",
    "script",
    "style",
    "link",
    "meta",
    "noscript",
    "template",
    "nextjs-portal",
    "next-route-announcer",
  ]);
  const properties = (
    "display position box-sizing width height min-width min-height max-width max-height " +
    "margin padding border-top border-right border-bottom border-left border-radius outline outline-offset " +
    "background-color background-image background-position background-repeat background-size background-origin background-clip " +
    "box-shadow opacity visibility overflow-x overflow-y top right bottom left z-index isolation " +
    "transform transform-origin translate rotate scale filter backdrop-filter mix-blend-mode " +
    "flex-direction flex-wrap flex-grow flex-shrink flex-basis order align-items align-self align-content justify-content justify-items justify-self " +
    "grid-template-columns grid-template-rows grid-auto-flow grid-auto-columns grid-auto-rows grid-column grid-row grid-template-areas row-gap column-gap " +
    "font-family font-size font-style font-weight font-stretch font-variant font-feature-settings font-variation-settings line-height letter-spacing " +
    "color text-align text-indent text-transform text-decoration text-shadow text-overflow white-space overflow-wrap word-break word-spacing " +
    "direction writing-mode vertical-align list-style-type list-style-position object-fit object-position aspect-ratio " +
    "float clear border-collapse border-spacing caption-side table-layout appearance -webkit-text-fill-color -webkit-background-clip"
  ).split(/\s+/);
  const warnings = new Set();
  let count = 0;
  function styles(el, pseudo) {
    const css = getComputedStyle(el, pseudo);
    const result = {};
    for (const k of properties) {
      const value = css.getPropertyValue(k);
      if (value) result[k] = value;
    }
    if (result["-webkit-text-fill-color"] === result.color)
      delete result["-webkit-text-fill-color"];
    if (
      !pseudo &&
      el.computedStyleMap &&
      !el.matches(
        "img,svg,input,textarea,select,canvas,video,iframe,object,embed,meter,progress",
      )
    ) {
      const typed = el.computedStyleMap();
      for (const key of ["width", "height"])
        if (String(typed.get(key)) === "auto") result[key] = "auto";
    }
    return result;
  }
  function rect(el) {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x: x + scrollX, y: y + scrollY, width, height };
  }
  function pseudo(el, which) {
    const content = getComputedStyle(el, which).content;
    if (["none", "normal"].includes(content)) return [];
    if (!/^"(?:[^"\\]|\\.)*"$/.test(content)) {
      warnings.add("Complex generated content may differ");
      return [];
    }
    const value = content.slice(1, -1).replace(/\\(["\\])/g, "$1");
    return [
      {
        tag: "span",
        name: which,
        styles: styles(el, which),
        attrs: {},
        children: [value],
      },
    ];
  }
  function visit(el) {
    if (++count > 5000)
      throw new Error(
        "This capture exceeds 5,000 elements. Choose a smaller element.",
      );
    const tag = el.localName;
    if (ignored.has(tag) || getComputedStyle(el).display === "none")
      return null;
    const svg = el.namespaceURI === "http://www.w3.org/2000/svg";
    if (svg && ["title", "desc"].includes(tag)) return null;
    const n = {
      tag: allowed.has(tag) ? tag : "div",
      name: el.getAttribute("aria-label") || el.getAttribute("alt") || "",
      styles: styles(el),
      attrs: {},
      children: [],
    };
    if (el === document.body) n.sourceBody = true;
    // SVG geometry is described by its attributes. CSS paint can also come from classes.
    if (svg) {
      for (const a of el.attributes) {
        if (
          svgAttributes.has(a.name) &&
          !["src", "data-carton-shader", "id"].includes(a.name)
        )
          n.attrs[a.name] = a.value;
      }
      if (el.id) n.attrs.id = prefix + el.id;
      const href = el.getAttribute("href") || el.getAttribute("xlink:href");
      delete n.attrs.href;
      if (href?.startsWith("#")) n.attrs.href = "#" + prefix + href.slice(1);
      const css = getComputedStyle(el);
      for (const k of [
        "fill",
        "fill-rule",
        "fill-opacity",
        "stroke",
        "stroke-width",
        "stroke-linecap",
        "stroke-linejoin",
        "stroke-opacity",
        "stroke-dasharray",
        "stroke-dashoffset",
        "stop-color",
        "stop-opacity",
        "clip-path",
        "mask-image",
      ])
        n.styles[k] = css.getPropertyValue(k);
    }
    const unsupportedSvg =
      tag === "svg" &&
      [...el.querySelectorAll("*")].some((child) => {
        if (!allowed.has(child.localName))
          return !["title", "desc"].includes(child.localName);
        if (child.localName !== "use") return false;
        const ref =
          child.getAttribute("href") || child.getAttribute("xlink:href");
        return (
          !ref?.startsWith("#") ||
          !el.contains(document.getElementById(ref.slice(1)))
        );
      });
    const textInput =
      tag === "textarea" ||
      (tag === "input" &&
        /^(text|search|email|url|tel|number|password|button|submit|reset)$/.test(
          el.type,
        ));
    if (textInput || tag === "select") {
      n.tag = "div";
      const value =
        tag === "select"
          ? [...el.selectedOptions].map((o) => o.label).join(", ")
          : el.type === "password"
            ? "•".repeat(Math.min(el.value.length, 80))
            : el.value;
      n.children = [value || el.placeholder || ""];
      n.name ||= el.getAttribute("name") || tag;
    } else if (
      unsupportedSvg ||
      [
        "canvas",
        "iframe",
        "video",
        "input",
        "object",
        "embed",
        "meter",
        "progress",
      ].includes(tag) ||
      el.shadowRoot
    ) {
      n.tag = "img";
      n.raster = rect(el);
      if (!n.raster.width || !n.raster.height) return null;
      n.name ||= tag;
      n.attrs = { alt: n.name };
      warnings.add(n.name.slice(0, 64) + " captured as an image");
    } else if (tag === "img") {
      n.image = el.currentSrc || el.src;
      n.raster = rect(el);
      n.attrs.alt = el.alt;
    } else {
      for (const child of el.childNodes) {
        if (child.nodeType === Node.TEXT_NODE)
          n.children.push(child.textContent);
        else if (child.nodeType === Node.ELEMENT_NODE) {
          const layer = visit(child);
          if (layer) n.children.push(layer);
        }
      }
      if (!svg)
        n.children = [
          ...pseudo(el, "::before"),
          ...n.children,
          ...pseudo(el, "::after"),
        ];
    }
    // Scope fragment references so two imported versions of an icon can coexist.
    if (svg)
      for (const map of [n.attrs, n.styles]) {
        for (const [key, val] of Object.entries(map))
          map[key] = val.replace(
            /url\(["']?#([^"')]+)["']?\)/g,
            (_, id) => 'url("#' + prefix + id + '")',
          );
      }
    n.name ||=
      (n.children.every((c) => typeof c === "string") &&
        n.children.join("").trim()) ||
      el.id ||
      tag;
    return n;
  }
  const tree = visit(root);
  if (!tree) throw new Error("The selected element is hidden");
  const bounds = selector
    ? rect(root)
    : { x: scrollX, y: scrollY, width: innerWidth, height: innerHeight };
  // Chromium paints the document background over the whole viewport, even when
  // the body is shorter than the screen. Normal div layers do not do that.
  let backdrop = "white";
  if (!selector) {
    const htmlStyle = getComputedStyle(document.documentElement);
    tree.styles["min-height"] =
      Math.max(innerHeight, parseFloat(tree.styles["min-height"]) || 0) + "px";
    if (
      htmlStyle.backgroundColor === "rgba(0, 0, 0, 0)" &&
      htmlStyle.backgroundImage === "none"
    ) {
      const body = tree.children.find(
        (child) => typeof child !== "string" && child.sourceBody,
      );
      if (body)
        for (const key of Object.keys(body.styles)) {
          if (key.startsWith("background-")) {
            tree.styles[key] = body.styles[key];
            delete body.styles[key];
          }
        }
    }
  } else {
    for (
      let parent = root.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      const color = getComputedStyle(parent).backgroundColor;
      if (color !== "rgba(0, 0, 0, 0)") {
        backdrop = color;
        break;
      }
    }
    Object.assign(tree.styles, {
      position: "relative",
      margin: "0",
      top: "auto",
      right: "auto",
      bottom: "auto",
      left: "auto",
    });
    if (!tree.styles.transform || tree.styles.transform === "none")
      Object.assign(tree.styles, {
        "box-sizing": "border-box",
        width: bounds.width + "px",
        height: bounds.height + "px",
        // Limits relative to the old containing block, such as a modal dialog's
        // calc(100% - 38px), would clip the element inside its artboard.
        "min-width": "0px",
        "min-height": "0px",
        "max-width": "none",
        "max-height": "none",
      });
  }
  return {
    tree,
    bounds,
    backdrop,
    title: document.title,
    warnings: [...warnings],
  };
}
