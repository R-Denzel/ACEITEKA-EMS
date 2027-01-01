// Shows where you are in a long list. Takes the { total, page, pageSize } that every list from the server carries.
export default function Pager({ data, onPage }) {
  if (!data || data.total <= data.pageSize) return null;
  const { total, page, pageSize } = data;
  return (
    <div className="mt-3 flex flex-wrap items-center justify-end gap-2 text-sm">
      <span className="text-slate">{Math.min((page - 1) * pageSize + 1, total)} to {Math.min(page * pageSize, total)} of {total}</span>
      <button type="button" className="btn-ghost" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</button>
      <button type="button" className="btn-ghost" disabled={page * pageSize >= total} onClick={() => onPage(page + 1)}>Next</button>
    </div>
  );
}
