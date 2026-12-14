// Self-contained DOM function shared by approval binding and receipt matching.
// Native submitters can belong to a form elsewhere in the document and override
// its destination. Using closest('form') or only form.action misses both cases.
export function submissionTarget(node: Element) {
  if (
    node instanceof HTMLLabelElement &&
    node.control instanceof HTMLInputElement &&
    ["submit", "image"].includes(node.control.type)
  )
    node = node.control;
  if (!(node instanceof HTMLButtonElement || node instanceof HTMLInputElement)) return null;
  if (!node.form || !["submit", "image"].includes(node.type)) return null;
  const form = node.form;
  const url = new URL(node.hasAttribute("formaction") ? node.formAction : form.action, node.baseURI);
  url.hash = "";
  return {
    url: url.href,
    method: (node.hasAttribute("formmethod") ? node.formMethod : form.method).toUpperCase(),
    target: node.hasAttribute("formtarget")
      ? node.formTarget
      : form.target || node.ownerDocument.querySelector("base")?.target || "",
    enctype: node.hasAttribute("formenctype") ? node.formEnctype : form.enctype,
    noValidate: node.formNoValidate || form.noValidate,
  };
}
