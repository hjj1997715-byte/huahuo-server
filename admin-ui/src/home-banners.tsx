import { Alert, Button, Drawer, Empty, Form, Input, InputNumber, Select, Skeleton, Switch, Tag } from 'antd';
import { useEffect, useState } from 'react';
import type { BannerInput, BannerRow } from '../../src/modules/home-banners/model';
import { AdminApiError, adminRequest } from './session';

const path = 'home-banners';
const errorMessages: Record<string, string> = {
  HOME_BANNER_IMAGE_URL_INVALID: '请输入有效的 HTTPS 图片地址。',
  HOME_BANNER_TARGET_INVALID: '请检查跳转地址。App 内页面使用 huahuoai://，网页使用 HTTPS。',
  HOME_BANNER_REVISION_CONFLICT: '这张轮播图已被修改，请重新加载后再编辑。',
};
type Notice = { type: 'error' | 'success'; text: string };

export function HomeBannersPage({ csrfToken, onSessionExpired }: { csrfToken: string; onSessionExpired: () => void }) {
  const [items, setItems] = useState<BannerRow[]>();
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<BannerRow>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>();
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    adminRequest<{ items: BannerRow[] }>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setItems(data.items);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      setLoadFailed(true);
    });
    return () => controller.abort();
  }, [attempt, onSessionExpired]);

  function reload() {
    setItems(undefined);
    setLoadFailed(false);
    setAttempt(value => value + 1);
  }

  function edit(item?: BannerRow) {
    setNotice(undefined);
    const last = items?.at(-1)?.sortOrder ?? 0;
    setEditing(item ?? {
      id: crypto.randomUUID(), revision: 0, title: '', img_url: '', type: 'scheme', url: '',
      sortOrder: Math.min(last + 10, 2147483647), enabled: false,
    });
  }

  async function save(id: string, input: BannerInput) {
    setSaving(true);
    setNotice(undefined);
    try {
      await adminRequest<BannerRow>(`${path}/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify(input),
      });
      setEditing(undefined);
      setNotice({ type: 'success', text: input.enabled ? '已保存，首页列表已更新。' : '已保存为下架状态。' });
      reload();
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      const message = error instanceof AdminApiError && errorMessages[error.code ?? ''];
      setNotice({ type: 'error', text: message || '保存失败，请检查字段或重新加载。' });
    } finally {
      setSaving(false);
    }
  }

  function toggle({ id, ...input }: BannerRow) {
    void save(id, { ...input, enabled: !input.enabled });
  }

  return <section className="grid min-w-0 gap-4">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-xl font-semibold">首页轮播图</h1>
      <div className="flex gap-2">
        <Button disabled={saving} onClick={() => { setNotice(undefined); reload(); }}>重新加载</Button>
        <Button type="primary" disabled={!items || saving} onClick={() => edit()}>新增轮播图</Button>
      </div>
    </header>
    {notice && !editing && <Alert type={notice.type} title={notice.text} showIcon />}
    <div className="rounded-xl border border-console-line bg-white">
      {loadFailed ? <div className="p-5"><Alert type="error" title="无法加载轮播图，请重新加载。" showIcon /></div>
        : !items ? <div className="p-5"><Skeleton active /></div>
        : items.length === 0 ? <div className="p-8"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无轮播图" /></div>
        : <ul className="divide-y divide-console-line">{items.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="grid min-w-0 flex-1 gap-1.5">
            <div className="flex flex-wrap items-center gap-2"><strong className="wrap-anywhere">{item.title}</strong>
              <Tag color={item.enabled ? 'green' : 'default'}>{item.enabled ? '已上架' : '已下架'}</Tag>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-sm text-console-muted">
              <span>排序 {item.sortOrder}</span><span>{item.type === 'scheme' ? 'App 内页面' : 'H5 网页'}</span>
              <a className="text-console-accent" href={item.img_url} target="_blank" rel="noreferrer">查看图片</a>
            </div>
          </div>
          <div className="flex gap-2"><Button disabled={saving} onClick={() => edit(item)}>编辑</Button>
            <Button disabled={saving} onClick={() => toggle(item)}>{item.enabled ? '下架' : '上架'}</Button></div>
        </li>)}</ul>}
    </div>
    <Drawer title={editing?.revision ? '编辑轮播图' : '新增轮播图'} open={!!editing} onClose={() => { if (!saving) setEditing(undefined); }}>
      {editing && <Form key={editing.id} layout="vertical" initialValues={editing} disabled={saving}
        onFinish={(values: Omit<BannerInput, 'revision'>) => void save(editing.id, { ...values, revision: editing.revision })}>
        {notice && <div className="mb-4"><Alert type={notice.type} title={notice.text} showIcon /></div>}
        <Form.Item name="title" label="标题" rules={[{ required: true, whitespace: true, message: '请输入标题' }]}>
          <Input maxLength={120} />
        </Form.Item>
        <Form.Item name="img_url" label="图片地址" rules={[{ required: true, pattern: /^https:\/\//, message: '请输入 HTTPS 图片地址' }]}>
          <Input maxLength={4096} placeholder="https://" />
        </Form.Item>
        <Form.Item name="type" label="跳转类型"><Select options={[{ value: 'scheme', label: 'App 内页面' }, { value: 'h5', label: 'H5 网页' }]} /></Form.Item>
        <Form.Item name="url" label="跳转地址" rules={[{ required: true, whitespace: true, message: '请输入跳转地址' }]}>
          <Input maxLength={4096} placeholder="huahuoai://dubai 或 https://" />
        </Form.Item>
        <Form.Item name="sortOrder" label="排序值" extra="数值越小越靠前。" rules={[{ required: true, message: '请输入排序值' }]}>
          <InputNumber min={0} max={2147483647} precision={0} />
        </Form.Item>
        <Form.Item name="enabled" label="上架状态" valuePropName="checked"><Switch checkedChildren="上架" unCheckedChildren="下架" /></Form.Item>
        <Button htmlType="submit" type="primary" loading={saving}>保存</Button>
      </Form>}
    </Drawer>
  </section>;
}
