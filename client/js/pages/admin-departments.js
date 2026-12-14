// Role guard (must run before any page logic or API calls)
(function () {
  if (typeof APP === 'undefined' || typeof APP.requirePageRole !== 'function' || !APP.requirePageRole('admin')) {
    // Stop all further execution on this page when the guard fails
    throw new Error('Access denied: page requires admin role');
  }
})();

(function(){
  'use strict';
  const bodyEl = document.getElementById('deptTableBody');
  const searchEl = document.getElementById('deptSearch');

  function row(d){
    return `<tr>
      <td>${escapeHtml(d.code)}</td>
      <td>${escapeHtml(d.name)}</td>
      <td>${escapeHtml(d.hod||'-')}</td>
      <td>${Number(d.total_students||0)}</td>
      <td>${Number(d.total_teachers||0)}</td>
      <td>${Number(d.active_courses||0)}</td>
    </tr>`;
  }
  function render(items, allItems = items){
    if(!bodyEl) return;
    bodyEl.innerHTML = items && items.length ? items.map(row).join('') : '<tr><td colspan="6">No departments match the current filter</td></tr>';
    
    // Update overall summary stats from unfiltered collection so search doesn't distort totals
    updateStats(allItems);
  }
  function escapeHtml(s){ return String(s??'').replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c])); }

  function updateStats(items) {
    // Calculate totals from departments data
    const totalDepts = items.length;
    const totalStudents = items.reduce((sum, d) => sum + Number(d.total_students || 0), 0);
    const totalTeachers = items.reduce((sum, d) => sum + Number(d.total_teachers || 0), 0);
    const totalCourses = items.reduce((sum, d) => sum + Number(d.active_courses || 0), 0);
    
    // Update stat boxes
    const setEl = (id, val) => { const el = document.getElementById(id); if(el) el.textContent = val; };
    setEl('totalDepartments', totalDepts);
    setEl('totalStudents', totalStudents);
    setEl('totalTeachers', totalTeachers);
    setEl('totalCourses', totalCourses);
  }

  function renderError(){
    if(!bodyEl) return;
    bodyEl.innerHTML = '<tr><td colspan="6" style="text-align:center; padding: 2rem; font-family: \'IBM Plex Mono\', ui-monospace, monospace; letter-spacing: 0.08em; color: var(--text-secondary);">DEPARTMENTS UNAVAILABLE — COULD NOT REACH THE SERVER</td></tr>';
  }

  async function load(){
    try{
      let res;
      try{
        res = await fetch('/api/admin/departments', { headers: { Authorization: `Bearer ${APP.Storage.get('accessToken')||''}` }}).then(r=>r.ok?r.json():null);
      }catch(_){ res = null; }
      if(!res || !res.success){
        console.error('Departments endpoint failed');
        renderError();
        return;
      }
      const items = res?.data || [];
      const q = searchEl?.value?.trim()?.toLowerCase();
      const filtered = q? items.filter(d=>`${d.code} ${d.name} ${d.hod}`.toLowerCase().includes(q)) : items;
      render(filtered, items);
    }catch(err){ console.error('Departments load failed', err); render([]); }
  }

  searchEl?.addEventListener('input', debounce(load, 250));
  function debounce(fn,ms){ let t; return (...a)=>{ clearTimeout(t); t=setTimeout(()=>fn.apply(this,a),ms); }; }

  const modalEl = document.getElementById('departmentModal');

  function notifyDept(message, type) {
    if (window.Toast?.[type]) window.Toast[type](message);
    else if (window.Toast?.show) window.Toast.show({ type, message });
    else if (window.APP?.showToast) window.APP.showToast(message, type);
    else console.warn(message);
  }

  function openDepartmentModal(){
    if (!modalEl) { console.warn('Department modal not found'); return; }
    document.getElementById('modalTitleText').textContent = 'Add New Department';
    modalEl.style.display = 'flex';
  }

  window.closeDepartmentModal = function(){
    if (modalEl) modalEl.style.display = 'none';
  };

  window.exportDepartments = function(){
    fetch('/api/admin/departments', { headers: { Authorization: `Bearer ${APP.Storage.get('accessToken')||''}` } })
      .then(r => r.ok ? r.json() : null)
      .then(res => {
        const items = res?.data || [];
        if (!items.length) { notifyDept('No departments available to export', 'warning'); return; }
        const rows = [['Code','Name','HOD','Students','Faculty','Courses']].concat(
          items.map(d => [d.code, d.name, d.hod || '', d.total_students || 0, d.total_teachers || 0, d.active_courses || 0])
        );
        const csv = rows.map(row => row.map(cell => {
          const raw = String(cell ?? '');
          const val = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
          return /[",\n]/.test(val) ? '"' + val.replace(/"/g, '""') + '"' : val;
        }).join(',')).join('\n');
        const blob = new Blob(["\ufeff" + csv], { type: 'text/csv;charset=utf-8;' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `departments-${new Date().toISOString().split('T')[0]}.csv`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(link.href);
        notifyDept('Departments exported to CSV', 'success');
      })
      .catch(err => console.error('Export departments failed', err));
  };

  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('addDeptBtn')?.addEventListener('click', openDepartmentModal);
    const form = document.getElementById('departmentForm');
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      notifyDept('Department creation via web UI is read-only; manage departments in backend config.', 'info');
      window.closeDepartmentModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalEl && modalEl.style.display === 'flex') window.closeDepartmentModal();
    });
  });

  document.addEventListener('DOMContentLoaded', load);
})();
