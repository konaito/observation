// /stats の表を data 属性から読み、JSON にする（agent-browser eval に渡す）
(() => {
  const rows = (id) => [...document.querySelectorAll(`[data-testid=${id}] tbody tr`)]
  const fields = (tr) => Object.fromEntries([...tr.querySelectorAll("[data-field]")].map((td) => [td.dataset.field, Number(td.textContent)]))
  return JSON.stringify({
    filter: document.querySelector("[data-testid=repo-filter]")?.dataset.repo ?? null,
    daily: rows("daily").map((tr) => ({ day: tr.dataset.day, ...fields(tr) })),
    durations: rows("durations").map((tr) => ({
      kind: tr.dataset.kind,
      n: Number(tr.dataset.n),
      medianSec: tr.dataset.medianSec === "" ? null : Number(tr.dataset.medianSec),
      p90Sec: tr.dataset.p90Sec === "" ? null : Number(tr.dataset.p90Sec),
      few: tr.querySelector("[data-few]")?.dataset.few,
      text: tr.innerText,
    })),
    open: rows("open-series").map((tr) => ({ day: tr.dataset.day, ...fields(tr) })),
    repos: rows("repos").map((tr) => ({ repo: tr.dataset.repo, ...fields(tr) })),
    actors: rows("actors").map((tr) => ({ actor: tr.dataset.actor, bot: tr.dataset.bot, ...fields(tr), text: tr.innerText })),
  })
})()
