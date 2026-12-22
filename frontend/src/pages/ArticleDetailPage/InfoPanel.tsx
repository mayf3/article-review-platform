import React from 'react';
import { Descriptions, Tag, Button, Space, Spin, Select, message } from 'antd';
import { LinkOutlined, SendOutlined, SyncOutlined, ExportOutlined } from '@ant-design/icons';
import {
  useArticle,
  useUpdateArticle,
  useHandoffPublish,
  useSyncPublish,
} from '../../api/queries';
import type { Complexity } from '../../types';
import {
  STATUS_LABELS,
  STATUS_COLORS,
  PRIORITY_LABELS,
  PRIORITY_COLORS,
  PLATFORM_LABELS,
  COMPLEXITY_LABELS,
  COMPLEXITY_ICONS,
} from '../../types';

interface InfoPanelProps {
  articleId: number;
}

const PUBLISH_HUB_ORIGIN = `http://${'127.0.0.1'}:18770`;

const InfoPanel: React.FC<InfoPanelProps> = ({ articleId }) => {
  const { data: article, isLoading } = useArticle(articleId);
  const updateMutation = useUpdateArticle();
  const handoffMutation = useHandoffPublish(articleId);
  const syncMutation = useSyncPublish(articleId);

  const handleComplexityChange = (value: Complexity) => {
    updateMutation.mutate(
      { id: articleId, values: { complexity: value } },
      {
        onSuccess: () => message.success('复杂度已更新'),
        onError: (err) => message.error(err.message),
      },
    );
  };

  const handleHandoff = () => {
    handoffMutation.mutate(undefined, {
      onSuccess: (res) => {
        if (res.releaseId) {
          message.success(`已送往统一分发台（${res.releaseId}），请前往确认发布`);
          if (res.releaseUrl) {
            window.open(res.releaseUrl, '_blank', 'noopener,noreferrer');
          }
        } else {
          message.warning('已投递到分发台，但未返回发布包编号');
        }
      },
      onError: (err) => message.error(err.message || '送去发布失败，请确认分发台已启动'),
    });
  };

  const handleSync = () => {
    syncMutation.mutate(undefined, {
      onSuccess: (res) => {
        const s = res.summary;
        if (s.totalTasks === 0) {
          message.info('分发台尚无发布任务（可能仍在等待审批）');
        } else if (s.allVerifiedPublished) {
          message.success(`已确认发布完成（${s.verifiedPublishedCount} 个平台已回读）`);
        } else {
          message.info(
            `已同步：已确认 ${s.verifiedPublishedCount} / 进行中 ${s.inProgressCount} / 异常 ${s.failedCount}`,
          );
        }
      },
      onError: (err) => message.error(err.message || '同步发布状态失败'),
    });
  };

  if (isLoading) {
    return <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div>;
  }

  if (!article) return null;

  const formatDate = (date: string | null | undefined) =>
    date ? new Date(date).toLocaleString('zh-CN') : '-';

  const releaseUrl = article.publish_release_id
    ? `${PUBLISH_HUB_ORIGIN}/?release=${encodeURIComponent(article.publish_release_id)}`
    : null;

  const links = [
    { key: 'feishu', label: '飞书文档', url: article.feishu_url },
    { key: 'github', label: 'GitHub', url: article.github_url },
    { key: 'wechat', label: '微信草稿', url: article.wechat_draft_url },
  ].filter((l) => l.url);

  const platformStatusEntries = Object.entries(article.platform_status || {});
  const platformStatusLabel: Record<string, { text: string; color: string }> = {
    published: { text: '已发布', color: 'green' },
    publishing: { text: '发布中', color: 'gold' },
    failed: { text: '异常', color: 'red' },
    pending: { text: '待发布', color: 'default' },
  };

  return (
    <div style={{ padding: '16px 0' }}>
      <div
        style={{
          marginBottom: 16,
          padding: 12,
          borderRadius: 8,
          border: '1px solid #d9e8e6',
          background: '#f7fbfa',
        }}
      >
        <div style={{ fontWeight: 600, marginBottom: 8, fontSize: 14 }}>统一分发</div>
        <Space wrap size={8}>
          <Button
            type="primary"
            icon={<SendOutlined />}
            loading={handoffMutation.isPending}
            onClick={handleHandoff}
          >
            {article.publish_release_id ? '重新打包送去发布' : '送去发布'}
          </Button>
          {releaseUrl && (
            <>
              <Button
                icon={<ExportOutlined />}
                href={releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                去分发台审批
              </Button>
              <Button
                icon={<SyncOutlined />}
                loading={syncMutation.isPending}
                onClick={handleSync}
              >
                同步发布状态
              </Button>
            </>
          )}
        </Space>
        <div style={{ marginTop: 8, fontSize: 12, color: '#666' }}>
          {article.publish_release_id
            ? `发布包：${article.publish_release_id} · 上次同步：${formatDate(article.publish_synced_at)}`
            : '审稿通过后点击「送去发布」，系统会打包送到统一分发台，由你确认后再真实发往各平台。'}
        </div>
        {platformStatusEntries.length > 0 && (
          <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {platformStatusEntries.map(([platform, st]) => {
              const meta = platformStatusLabel[st] || { text: st, color: 'default' };
              return (
                <Tag key={platform} color={meta.color}>
                  {PLATFORM_LABELS[platform] || platform}：{meta.text}
                </Tag>
              );
            })}
          </div>
        )}
      </div>

      <Descriptions column={1} size="small" bordered>
        <Descriptions.Item label="标题">{article.title}</Descriptions.Item>
        <Descriptions.Item label="Slug">{article.slug}</Descriptions.Item>
        <Descriptions.Item label="状态">
          <Tag color={STATUS_COLORS[article.status]}>{STATUS_LABELS[article.status]}</Tag>
        </Descriptions.Item>
        <Descriptions.Item label="优先级">
          <Tag color={PRIORITY_COLORS[article.priority]}>{PRIORITY_LABELS[article.priority]}</Tag>
        </Descriptions.Item>
        <Descriptions.Item label="复杂度">
          <Select
            value={article.complexity ?? undefined}
            placeholder="未分级"
            allowClear
            style={{ width: 140 }}
            onChange={handleComplexityChange}
            loading={updateMutation.isPending}
            options={[
              { value: 'simple', label: `${COMPLEXITY_ICONS.simple} ${COMPLEXITY_LABELS.simple}` },
              { value: 'medium', label: `${COMPLEXITY_ICONS.medium} ${COMPLEXITY_LABELS.medium}` },
              { value: 'complex', label: `${COMPLEXITY_ICONS.complex} ${COMPLEXITY_LABELS.complex}` },
            ]}
          />
        </Descriptions.Item>
        <Descriptions.Item label="审稿轮次">{article.review_round || 0}</Descriptions.Item>
        <Descriptions.Item label="目标平台">
          {article.target_platforms?.map((p) => (
            <Tag key={p}>{PLATFORM_LABELS[p] || p}</Tag>
          ))}
        </Descriptions.Item>
        <Descriptions.Item label="来源">{article.source || '-'}</Descriptions.Item>
        <Descriptions.Item label="目标读者">{article.target_audience || '-'}</Descriptions.Item>
        <Descriptions.Item label="核心论点">{article.core_claim || '-'}</Descriptions.Item>
        <Descriptions.Item label="预估字数">{article.estimated_words || '-'}</Descriptions.Item>
        <Descriptions.Item label="创建时间">{formatDate(article.created_at)}</Descriptions.Item>
        <Descriptions.Item label="更新时间">{formatDate(article.updated_at)}</Descriptions.Item>
        <Descriptions.Item label="发布时间">{formatDate(article.published_at)}</Descriptions.Item>
      </Descriptions>

      {links.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 8, fontSize: 14 }}>外部存档链接</div>
          <Space direction="vertical" style={{ width: '100%' }}>
            {links.map((link) => (
              <Button
                key={link.key}
                type="link"
                icon={<LinkOutlined />}
                href={link.url!}
                target="_blank"
                style={{ padding: 0 }}
              >
                {link.label}
              </Button>
            ))}
          </Space>
        </div>
      )}
    </div>
  );
};

export default InfoPanel;
