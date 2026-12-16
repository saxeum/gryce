/* green - a text box.
 *
 *   index.html  the page: a heading, a textarea, a footer
 *   green.js    this file: keep the footer's character count in step
 *
 * There is no server-side anything; the text lives in the textarea and is
 * mirrored to localStorage so a reload keeps what you typed.
 */

const note = document.querySelector("#note");
const count = document.querySelector("#count");

const STORAGE_KEY = "green:note";

function render() {
  const n = note.value.length;
  count.textContent = `${n} character${n === 1 ? "" : "s"}`;
}

// restore what was last typed, if anything
note.value = localStorage.getItem(STORAGE_KEY) ?? "";

note.addEventListener("input", () => {
  render();
  try {
    localStorage.setItem(STORAGE_KEY, note.value);
  } catch {
    // private mode / quota: the box still works, it just will not persist
  }
});

render();
note.focus();
