// The list of blocks that make up a design. Each block opens and closes to keep the list short. Each kind
// is a <template> in index.html, and its controls name the option they set with data-key, so a block is
// just { type, ...options }.
// Pictures also carry blob, the original file, and bitmap, the decoded picture.
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});

  // onChange() runs whenever the design changes, onError(text) when a file isn't a picture,
  // onFocus(block or null) when the keyboard goes to another block, and announce(text) tells screen
  // reader users what moved.
  function createEditor({ list, onChange, onError, onFocus, announce }) {
    const blocks = [];
    const elements = new Map(); // block -> its <li>
    let count = 0;
    let lastField = null; // the text box used last, for typeIn()

    const part = (block, selector) => elements.get(block).querySelector(selector);
    const read = (control) => {
      if (control.type === "checkbox") return control.checked;
      const number = "number" in control.dataset ? +control.value : NaN;
      return Number.isNaN(number) ? control.value : number;
    };
    const nameOf = (block) => elements.get(block).querySelector(".block-name").textContent;

    // Only a design with several blocks needs to be put in order.
    function refresh() {
      blocks.forEach((block, i) => {
        const element = elements.get(block);
        element.querySelector("[data-action=up]").disabled = i === 0;
        element.querySelector("[data-action=down]").disabled = i === blocks.length - 1;
      });
    }

    function insert(type) {
      const element = document.getElementById("block").content.firstElementChild.cloneNode(true);
      const template = document.getElementById(`block-${type}`);
      const { name } = template.dataset;
      const block = { type };
      const id = ++count;
      element.querySelector(".block-body").append(template.content.cloneNode(true));
      element.querySelector(".block-name").textContent = name;
      element.querySelector(".block-icon use").setAttribute("href", `#i-${type}`);
      element.querySelector("details").open = true;
      for (const node of element.querySelectorAll("[id]")) node.id += `-${id}`;
      for (const node of element.querySelectorAll("[name]")) node.name += `-${id}`;
      for (const node of element.querySelectorAll("[for]")) node.htmlFor += `-${id}`;
      for (const node of element.querySelectorAll("[aria-describedby]")) node.setAttribute("aria-describedby", `${node.getAttribute("aria-describedby")}-${id}`);
      for (const control of element.querySelectorAll("[data-key]")) {
        if (control.type !== "radio" || control.checked) block[control.dataset.key] = read(control);
      }
      if (type === "image") Object.assign(block, { turns: 0, blob: null, bitmap: null });
      element.dataset.type = type;
      for (const button of element.querySelectorAll(".block-tools button")) button.setAttribute("aria-label", `${button.title}: ${name}`);
      blocks.push(block);
      elements.set(block, element);
      list.append(element);
      return block;
    }

    const isBlank = (block) => (block.type === "image" ? !block.bitmap : block.type !== "line" && !block.text.trim());

    function remove(block) {
      elements.get(block).remove();
      elements.delete(block);
      blocks.splice(blocks.indexOf(block), 1);
    }

    // Adds a block and closes the others. A design that's still empty is replaced, so starting with a
    // picture leaves no blank text.
    function add(type) {
      if (blocks.length === 1 && isBlank(blocks[0])) remove(blocks[0]);
      for (const block of blocks) part(block, "details").open = false;
      const block = insert(type);
      refresh();
      onChange();
      return block;
    }

    function move(block, by, button) {
      const from = blocks.indexOf(block), to = from + by;
      if (to < 0 || to >= blocks.length) return;
      blocks.splice(from, 1);
      blocks.splice(to, 0, block);
      const next = blocks[to + 1] ? elements.get(blocks[to + 1]) : null;
      if (list.moveBefore) list.moveBefore(elements.get(block), next);
      else list.insertBefore(elements.get(block), next);
      refresh();
      // Keep the keyboard where it was, or on the other arrow once this one has nowhere left to go.
      const other = elements.get(block).querySelector(`[data-action=${by < 0 ? "down" : "up"}]`);
      (button.disabled ? other : button).focus();
      announce(`${nameOf(block)} moved to ${to + 1} of ${blocks.length}.`);
      onChange();
    }

    // Decodes a picture file and puts it in block, or in the first picture block that's still empty.
    async function setPicture(file, block) {
      let bitmap;
      try {
        bitmap = await createImageBitmap(file);
      } catch {
        onError("That file couldn’t be opened as a picture.");
        return;
      }
      const target = block ?? blocks.find((b) => b.type === "image" && !b.bitmap) ?? add("image");
      Object.assign(target, { blob: file, bitmap, turns: 0 });
      showFile(target);
      onChange();
    }

    // Shows the name of a dropped, pasted or shared picture next to its file button.
    function showFile(block) {
      const { blob } = block, chosen = new DataTransfer();
      chosen.items.add(blob instanceof File ? blob : new File([blob], "picture", { type: blob.type }));
      elements.get(block).querySelector("input[type=file]").files = chosen.files;
    }

    const blockAt = (node) => {
      const element = node.closest(".block");
      return blocks.find((block) => elements.get(block) === element);
    };

    list.addEventListener("input", ({ target }) => {
      const { key } = target.dataset;
      const block = blockAt(target);
      if (target.type === "file") { if (target.files[0]) setPicture(target.files[0], block); return; }
      if (!block || !key) return;
      block[key] = read(target);
      onChange();
    });

    list.addEventListener("click", ({ target }) => {
      const button = target.closest("[data-action]");
      const block = button && blockAt(button);
      if (!block) return;
      const { action } = button.dataset;
      if (action === "up") move(block, -1, button);
      else if (action === "down") move(block, 1, button);
      else if (action === "turn") { block.turns = (block.turns + 1) % 4; onChange(); }
      else if (action === "remove") {
        const at = blocks.indexOf(block);
        announce(`${nameOf(block)} removed.`);
        remove(block);
        if (!blocks.length) insert("text");
        refresh();
        part(blocks[Math.min(at, blocks.length - 1)], "summary").focus(); // not its text, which would bring up a phone's keyboard
        onChange();
      }
    });

    function focus(block) {
      part(block, "details").open = true;
      part(block, ".block-body").querySelector("textarea, input, select")?.focus();
    }

    list.addEventListener("focusin", ({ target }) => {
      if (target.dataset.key === "text") lastField = target;
      onFocus(blockAt(target) ?? null);
    });
    list.addEventListener("focusout", ({ relatedTarget }) => { if (!list.contains(relatedTarget)) onFocus(null); });

    // Types into the text box used last, where its cursor is.
    function typeIn(text) {
      const field = lastField?.isConnected ? lastField : list.querySelector("[data-key=text]");
      const block = field ? blockAt(field) : add("text");
      const box = field ?? part(block, "[data-key=text]");
      part(block, "details").open = true;
      box.focus();
      box.setRangeText(text, box.selectionStart, box.selectionEnd, "end");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }

    // What a closed block says about itself.
    function excerpt(block) {
      if (block.type === "image") return block.blob ? block.blob.name || "Picture" : "Nothing chosen yet";
      if (block.type === "line") return part(block, "select").selectedOptions[0].text;
      return block.text.split("\n").find((line) => line.trim()) ?? "Empty";
    }

    // Brings the list up to date, and shows what's wrong with a block next to it.
    // notes: block -> { error } or { warning }.
    function showNotes(notes) {
      const put = (element, text) => { if (element.textContent !== text) element.textContent = text; };
      for (const block of blocks) {
        const { error, warning } = notes.get(block) ?? {};
        const note = part(block, ".block-note");
        elements.get(block).toggleAttribute("data-empty", isBlank(block));
        put(part(block, ".block-excerpt"), excerpt(block));
        part(block, ".block-alert").hidden = !(error ?? warning);
        if (!note) continue;
        put(note, error ?? warning ?? "");
        note.toggleAttribute("data-error", Boolean(error));
      }
    }

    return { blocks, add, setPicture, showNotes, focus, typeIn, elementOf: (block) => elements.get(block) };
  }

  TP.createEditor = createEditor;
})();
