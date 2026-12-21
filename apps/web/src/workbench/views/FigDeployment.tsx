import { roles } from './FigDeploymentState';
import { WorkbenchDropdown } from '../components/WorkbenchDropdown';
type Settings = Record<string, string>;

export function validateDeployment(data: Settings) {
  let gpu = 0,
    nic = 0;
  for (const role of roles(data.推理模式!, data.编排框架!)) {
    const number = (k: string, defaultValue = 1) => Number(data[role + ' ' + k] || defaultValue);
    const instances = number('实例数', Number(data.实例数 || 1));
    const nodes = data[role + ' 分布式'] === '开启' ? number('节点数') : 1;
    const cards = number('单机卡数');
    const interfaces = number('网卡数', 0);
    if (!Number.isSafeInteger(interfaces) || interfaces < 0) return role + ' 的网卡数必须为非负整数';
    nic += instances * Math.max(interfaces, nodes > 1 ? nodes : 0);

    if (
      ![
        instances,
        nodes,
        cards,
        number('CPU'),
        number('内存'),
        number('TP'),
        number('DP'),
        number('PP'),
      ].every((n) => Number.isSafeInteger(n) && n > 0)
    )
      return role + ' 的资源数必须为正整数';
    if (!/router|proxy|frontend/.test(role)) {
      gpu += instances * nodes * cards;
    }
  }
  if (gpu > 64 || nic > 16) return '模拟集群资源不足 · 需要 ' + gpu + ' 张 GPU 和 ' + nic + ' 张网卡';
  return '';
}

export function Deployment({
  data,
  change,
  locked,
  storageLocked,
}: {
  data: Settings;
  change: (s: Settings) => void;
  locked: boolean;
  storageLocked: boolean;
}) {
  const preset = data.部署方式 === '预置模板';
  const group = roles(data.推理模式!, data.编排框架!);
  function field(k: string, choices?: string[], disabled = false, title = k) {
    const value = data[k] ?? choices?.[0] ?? '';
    function set(v: string) {
      change({ ...data, [k]: v });
    }
    return (
      <label key={k}>
        {title}
        {choices ? (
          <WorkbenchDropdown
            disabled={disabled}
            ariaLabel={k}
            value={value}
            onChange={set}
            options={choices.map((value) => ({ value, label: value }))}
          />
        ) : (
          <input disabled={disabled} value={value} onChange={(e) => set(e.target.value)} />
        )}
      </label>
    );
  }
  return (
    <>
      <p>模拟集群 · 64 张 GPU · 16 张网卡</p>
      {field('PVC名称', ['model-weights', 'models'], locked || storageLocked)}
      {field('存储目录', undefined, storageLocked)}
      <p>挂载路径　/mnt/data</p>
      {field('编排框架', ['llm-d', 'Dynamo'], locked || preset)}
      {group.map((role) => {
        const attr = (key: string, choices?: string[], editable = false) =>
          field(role + ' ' + key, choices, preset && !editable, key);
        return (
          <details key={role}>
            <summary>{role}</summary>
            {attr('实例数', undefined, true)}
            {attr('镜像', undefined, true)}
            {attr('CPU')}
            {attr('内存')}
            {!/router|proxy|frontend/.test(role) && (
              <>
                {attr('GPU类型', ['NVIDIA', 'AMD'])}
                {attr('GPU型号', data[role + ' GPU类型'] === 'AMD' ? ['MI300'] : ['H100', 'A100'])}
                {attr('分布式', ['关闭', '开启'])}
                {data[role + ' 分布式'] === '开启' && attr('节点数')}
                {attr('单机卡数')}
                {attr('TP')}
                {attr('DP')}
                {attr('PP')}
                {attr('EP', ['关闭', '开启'])}
                {attr('KV Cache Offload', ['关闭', '开启'])}
                {data[role + ' KV Cache Offload'] === '开启' &&
                  attr('Redis 实例', ['redis-default', 'redis-cache'])}
              </>
            )}
            {attr('网卡数', undefined, true)}
            {attr('环境变量')}
            {attr('健康检查', ['存活检查', '就绪检查', '启动检查'])}
            {attr('运行参数')}
            {attr('启动命令')}
          </details>
        );
      })}
    </>
  );
}
