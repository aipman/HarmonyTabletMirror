'use strict';

const activityName = (() => {
  const stream = document.querySelector('#activity-items');
  const empty = document.querySelector('#activity-empty');
  const rows = new Map();
  const statuses = { running: '执行中', completed: '已完成', failed: '调用失败', interrupted: '已中断' };
  const operations = {
    help: '查看帮助', download_skill: '下载技能', get_user_selection: '读取用户选中项', read_skill_section: '查阅使用指南',
    list_devices: '查看设备', devices: '查看设备',
    connect: '连接投屏', disconnect: '断开投屏', capture_frame: '抓取当前帧', record_video: '录制屏幕',
    tap: '点击', long_press: '长按', swipe: '滑动', touch: '触控', control: '控制设备',
    retry_touch: '重试触控',
    keyboard: '键盘输入', input_text: '输入文字', system_key: '系统按键', key: '系统按键',
    set_keep_awake: '设置测试常亮', keep_awake: '设置测试常亮',
    install_hap: '安装 HAP', install_signed: '安装 HAP', sign_install_capture: '签名安装采集应用',
    install: '签名安装采集应用', authorize_huawei: '华为账号签名授权', huawei_login: '华为账号签名授权',
    mcp_change: '调整 MCP 服务', mcp_copy: '复制接入配置', 'tools/call': '工具调用',
    video_output_list: '查看视频输出方式', video_output_start: '开启视频输出', video_output_stop: '停止视频输出',
    video_output_status: '查看视频输出状态', video_output_clients: '查看视频接收端',
    video_output_stats: '查看视频输出统计', video_output_copy: '复制视频输出地址',
    video_output_copy_format: '复制输入格式',
    video_output_set_monitor: '调整电脑播放音量',
    video_output_audio_waveform: '读取设备音频波形',
    video_output_set_pure_mode: '切换纯净模式',
    video_output_obs_detect: '检测 OBS', video_output_obs_connect: '接入 OBS Studio',
    view_capture: '抓取参考帧', capture_view_reference: '抓取参考帧',
    list_plugins: '查看插件', install_plugin: '安装插件', set_plugin_enabled: '设置插件启用状态', remove_plugin: '卸载插件',
    create_view: '登记视图', update_view: '更新视图', list_view_library: '浏览视图库',
    create_library_snapshot: '创建视图库快照', list_library_snapshots: '查看视图库快照',
    export_library: '导出数据库', import_library: '导入数据库',
    list_library_items: '浏览库条目', create_library_items: '批量新建',
    remove_library_items: '批量删除', clear_library: '清空库',
    restore_library_snapshot: '恢复视图库快照', reveal_view_snapshot: '定位快照文件',
    get_view_details: '查看视图详情', inspect_view_feature: '查看特征判定', list_views: '查看视图列表', link_views: '关联视图',
    remove_view: '删除视图', unlink_views: '解除关联',
    create_view_group: '新建分组', rename_view_group: '重命名视图组', remove_view_group: '移除分组',
    move_view: '移动视图', list_feature_algorithms: '查看特征算法', probe_view_features: '试验特征',
    create_view_feature: '登记特征', add_view_feature_variant: '追加特征外观', test_view_feature: '复测特征',
    set_view_feature_role: '更新特征角色', update_view_feature: '更新特征', remove_view_feature: '删除特征',
    recognize_view: '识别视图', locate_view_target: '定位按钮',
    execute_step: '执行单步跳转', run_test: '运行测试', navigate_to_view: '导航到视图',
    list_sequences: '查看步骤序列', get_sequence: '读取步骤序列', save_sequence: '保存步骤序列',
    remove_sequence: '删除步骤序列', run_sequence: '执行步骤序列', sequence_status: '查询步骤执行状态',
    stop_sequence: '停止步骤序列', assert_frame: '画面断言', run_steps: '执行临时步骤',
    list_test_cases: '检索测试用例', get_test_case: '查看测试用例', save_test_case: '保存测试用例',
    remove_test_case: '删除测试用例', run_test_case: '执行测试用例',
    record_test_case_result: '记录手工结果', list_test_case_runs: '查看用例历史',
    release_artifacts: '释放临时文件', replay_view_samples: '回放视图样本',
    save_view_sample: '保存视图样本', list_view_samples: '查看视图样本', label_view_sample: '修正样本标注',
    preview_view_sample: '预览样本截图', remove_view_sample: '删除样本',
  };
  const shortTime = new Intl.DateTimeFormat(locale, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const fullTime = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' });

  function operationName(command, fallback = t('其他操作')) {
    // Desktop and CLI use camelCase or kebab-case for the same operations as MCP.
    const key = command.replace(/([a-z])([A-Z])/g, '$1_$2').replaceAll('-', '_').toLowerCase();
    return Object.hasOwn(operations, key) ? t(operations[key]) : fallback;
  }

  function field(list, label, value) {
    const name = document.createElement('dt');
    name.textContent = label;
    const text = document.createElement('dd');
    text.textContent = value;
    list.append(name, text);
  }

  function payload(row, name, label, value) {
    if (value === undefined) return;
    let section = row.querySelector('.' + name);
    if (!section) {
      section = document.createElement('details');
      section.className = name;
      section.append(document.createElement('summary'), document.createElement('pre'));
      row.append(section);
    }
    const note = value?.redacted ? t('已隐藏敏感内容') : value?.truncated ? t('内容已截断') : '';
    section.firstElementChild.textContent = [t(label), note].filter(Boolean).join(' · ');
    // Only format the sanitized payload while it is visible.
    const render = () => {
      section.lastElementChild.textContent = section.open ? JSON.stringify(value, null, 2) : '';
    };
    section.ontoggle = render;
    render();
  }

  function show(entry) {
    let row = rows.get(entry.id);
    if (!row) {
      row = document.createElement('details');
      row.dataset.start = entry.startedAt;
      row.append(document.createElement('summary'), document.createElement('dl'));
      const next = [...stream.querySelectorAll(':scope > details')].find(item => Number(item.dataset.start) <= entry.startedAt);
      stream.insertBefore(row, next ?? null);
      rows.set(entry.id, row);
    }
    row.dataset.status = entry.status;
    const [summary, detail] = row.children;
    const heading = document.createElement('span');
    heading.className = 'activity-heading';
    const time = document.createElement('time');
    const instant = entry.finishedAt ?? entry.startedAt;
    time.dateTime = new Date(instant).toISOString();
    time.textContent = shortTime.format(instant);
    const label = document.createElement('span');
    const command = entry.command ?? '';
    label.textContent = operationName(command);
    label.title = label.textContent;
    const status = document.createElement('span');
    status.textContent = t(entry.result?.status === 'queued' ? '已入队' : statuses[entry.status] ?? '已完成');
    heading.append(time, label, status);
    summary.replaceChildren(heading);
    const source = entry.source?.toLowerCase();
    detail.replaceChildren();
    field(detail, t(source === 'mcp' ? 'MCP 命令' : '命令'), command);
    field(detail, t('来源'), source === 'mcp' ? entry.actor || t('未命名 Agent') : source === 'cli' ? 'CLI' : t('桌面端'));
    field(detail, t('开始时间'), fullTime.format(entry.startedAt));
    if (entry.finishedAt !== undefined) field(detail, t('结束时间'), fullTime.format(entry.finishedAt));
    payload(row, 'activity-args', '参数', entry.args);
    if (entry.response !== undefined) {
      payload(row, 'activity-response', '响应', entry.response);
    } else if (Object.keys(entry.result ?? {}).length) {
      payload(row, 'activity-response', '结果摘要', entry.result);
    }
    empty.hidden = true;
    if (rows.size > 300) {
      const oldest = stream.lastElementChild;
      for (const [id, item] of rows) {
        if (item !== oldest) continue;
        rows.delete(id);
        oldest.remove();
        break;
      }
    }
  }

  tablet.activityChanged(show);
  void tablet.activityList().then(entries => {
    for (const entry of entries) {
      if (!rows.has(entry.id)) show(entry);
    }
  }).catch(() => {});
  return operationName;
})();
