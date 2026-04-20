// PRD智能解析工具 - 完整实现
// 包含：文本分块、正则初筛、并发控制、API调用

// ==================== 1. 文本分块函数 ====================
function splitPRDChunks(text) {
  // 先按双换行符分割成段落
  const paragraphs = text.split(/\n\s*\n/);
  
  // 过滤掉无效段落（版本记录、目录、纯数字页码等）
  const validParagraphs = paragraphs.filter(p => {
    const trimmed = p.trim();
    
    // 过滤掉版本记录表格
    if (/版本号|修订记录|修改日期/.test(trimmed)) return false;
    
    // 过滤掉纯目录项（比如 "3.2.1 xxx"）
    if (/^\d+\.\d+(\.\d+)?\s+.+$/.test(trimmed) && trimmed.length < 50) return false;
    
    // 过滤掉纯数字页码
    if (/^\d+$/.test(trimmed)) return false;
    
    // 过滤掉太短的段落（少于10个字，大概率是标题或注释）
    if (trimmed.length < 10) return false;
    
    return true;
  });
  
  // 合并相邻的短段落，保证语义完整性
  const chunks = [];
  let currentChunk = '';
  
  validParagraphs.forEach(para => {
    if (currentChunk.length + para.length < 800) {
      // 如果合并后不超过800字，就拼在一起
      currentChunk += (currentChunk ? '\n' : '') + para;
    } else {
      // 超过阈值就保存当前chunk，开始新的
      if (currentChunk) chunks.push(currentChunk);
      currentChunk = para;
    }
  });
  
  // 别忘了最后一个chunk
  if (currentChunk) chunks.push(currentChunk);
  
  return chunks;
}

// ==================== 2. 正则初筛函数 ====================
function isFieldRequirement(text) {
  const fieldKeywords = /填写|输入|选择|录入|上传|勾选|下拉|单选|多选/g;
  const fieldPatterns = [
    /需要填写/,
    /请输入/,
    /选择.+选项/,
    /支持.+格式/,
    /最多.+个字符/,
    /必填|可选/
  ];
  
  // 先检查关键词
  if (!fieldKeywords.test(text)) return false;
  
  // 再检查模式匹配（至少命中一个）
  return fieldPatterns.some(pattern => pattern.test(text));
}

function isButtonRequirement(text) {
  const buttonKeywords = /点击|按钮|触发|跳转|提交|确认|取消/g;
  return buttonKeywords.test(text);
}

function isPageRequirement(text) {
  const pageKeywords = /页面|路由|模块|布局|导航/g;
  return pageKeywords.test(text) && text.length > 30;
}

// ==================== 3. System Prompt模板 ====================
const FIELD_EXTRACTION_PROMPT = `你是一个专业的前端需求分析师，负责从PRD文本中提取字段需求信息。

请严格按照以下JSON格式输出，不要添加任何额外说明：

{
  "type": "field",
  "fieldName": "字段的英文或拼音命名（小驼峰，如userName或yonghuming）",
  "label": "字段的中文标签（如：用户名）",
  "componentType": "组件类型（input/select/textarea/datePicker/upload/radioGroup/checkboxGroup）",
  "placeholder": "占位符文本（如果没有则留空字符串）",
  "rules": [
    {
      "type": "required|max|min|pattern|email|phone|custom",
      "value": "规则的具体值（如max为20，pattern为正则字符串）",
      "message": "校验失败的提示文案"
    }
  ],
  "defaultValue": "默认值（如果没有则留空字符串）",
  "options": "如果是select/radio/checkbox类型，这里是选项数组 [{label: '选项1', value: '1'}]，否则为空数组"
}

命名规范：
1. 优先使用英文单词（email > youxiang，phone > shouji）
2. 如果没有对应英文，使用拼音小驼峰（xingming，shenfenzheng）
3. 禁止使用拼音首字母缩写（禁止xm，sfz）

校验规则映射：
- "必填" → { type: "required", message: "xxx不能为空" }
- "最多N个字符" → { type: "max", value: N, message: "xxx最多N个字符" }
- "最少N个字符" → { type: "min", value: N, message: "xxx最少N个字符" }
- "手机号" → { type: "phone", message: "请输入正确的手机号" }
- "邮箱" → { type: "email", message: "请输入正确的邮箱地址" }

PRD原文：
{{prdChunk}}

请输出JSON：`;

const BUTTON_EXTRACTION_PROMPT = `你是一个专业的前端需求分析师，负责从PRD文本中提取按钮需求信息。

请严格按照以下JSON格式输出：

{
  "type": "button",
  "buttonText": "按钮显示文本",
  "triggerEvent": "触发事件（click/dblclick等）",
  "actions": [
    {
      "type": "validate|apiCall|navigate|showMessage|closeModal",
      "target": "目标对象（如form名称、API路径、路由路径等）",
      "method": "HTTP方法（仅apiCall需要）",
      "params": "额外参数（可选）"
    }
  ]
}

PRD原文：
{{prdChunk}}

请输出JSON：`;

const PAGE_EXTRACTION_PROMPT = `你是一个专业的前端需求分析师，负责从PRD文本中提取页面需求信息。

请严格按照以下JSON格式输出：

{
  "type": "page",
  "pageName": "页面中文名称",
  "routePath": "路由路径（如/user/profile）",
  "modules": ["模块1", "模块2"],
  "layout": "布局类型（single/twoColumn/threeColumn）",
  "description": "页面功能描述"
}

PRD原文：
{{prdChunk}}

请输出JSON：`;

// ==================== 4. API调用函数 ====================
async function callAI_API(prompt, apiKey, apiUrl, model, temperature) {
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: model,
      messages: [
        {
          role: 'user',
          content: prompt
        }
      ],
      temperature: temperature,
      max_tokens: 1024,
      response_format: { type: 'json_object' }
    })
  });

  if (!response.ok) {
    throw new Error(`API请求失败: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const content = data.choices[0].message.content;
  
  try {
    return JSON.parse(content);
  } catch (e) {
    // 如果解析失败，尝试提取JSON部分
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[0]);
    }
    throw new Error('返回内容不是有效的JSON格式');
  }
}

// ==================== 5. 并发控制函数 ====================
async function batchProcessWithConcurrency(chunks, processFn, concurrency = 3, onProgress = null) {
  const results = [];
  const total = chunks.length;
  let completed = 0;
  
  // 将chunks分成每组concurrency个
  for (let i = 0; i < chunks.length; i += concurrency) {
    const batch = chunks.slice(i, i + concurrency);
    
    // 并行处理当前批次
    const batchResults = await Promise.allSettled(
      batch.map(async (chunk, index) => {
        try {
          const result = await processFn(chunk);
          completed++;
          if (onProgress) onProgress(completed, total);
          return {
            index: i + index,
            success: true,
            data: result
          };
        } catch (error) {
          completed++;
          if (onProgress) onProgress(completed, total);
          return {
            index: i + index,
            success: false,
            error: error.message,
            chunk: chunk.substring(0, 100)
          };
        }
      })
    );
    
    // 收集结果
    results.push(...batchResults.map(r => r.value));
    
    // 每批之间加个小延迟，避免触发限流
    if (i + concurrency < chunks.length) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
  
  return results;
}

// ==================== 6. 主解析流程 ====================
async function parsePRD(prdText, config) {
  const { apiKey, apiUrl, model, temperature, concurrency } = config;
  
  // 第一步：文本分块
  const chunks = splitPRDChunks(prdText);
  updateStatus(`文本分块完成，共${chunks.length}个chunk`, 'info');
  
  // 第二步：分类筛选
  const fieldChunks = chunks.filter(isFieldRequirement);
  const buttonChunks = chunks.filter(isButtonRequirement);
  const pageChunks = chunks.filter(isPageRequirement);
  
  updateStatus(`分类完成：字段${fieldChunks.length}个，按钮${buttonChunks.length}个，页面${pageChunks.length}个`, 'info');
  
  // 第三步：并发调用API
  const allResults = [];
  const startTime = Date.now();
  
  // 处理字段需求
  if (fieldChunks.length > 0) {
    updateStatus('正在解析字段需求...', 'info');
    const fieldResults = await batchProcessWithConcurrency(
      fieldChunks,
      async (chunk) => {
        const prompt = FIELD_EXTRACTION_PROMPT.replace('{{prdChunk}}', chunk);
        return await callAI_API(prompt, apiKey, apiUrl, model, temperature);
      },
      concurrency,
      (completed, total) => {
        const percent = Math.round((completed / total) * 100);
        updateProgress(percent);
      }
    );
    allResults.push(...fieldResults);
  }
  
  // 处理按钮需求
  if (buttonChunks.length > 0) {
    updateStatus('正在解析按钮需求...', 'info');
    const buttonResults = await batchProcessWithConcurrency(
      buttonChunks,
      async (chunk) => {
        const prompt = BUTTON_EXTRACTION_PROMPT.replace('{{prdChunk}}', chunk);
        return await callAI_API(prompt, apiKey, apiUrl, model, temperature);
      },
      concurrency
    );
    allResults.push(...buttonResults);
  }
  
  // 处理页面需求
  if (pageChunks.length > 0) {
    updateStatus('正在解析页面需求...', 'info');
    const pageResults = await batchProcessWithConcurrency(
      pageChunks,
      async (chunk) => {
        const prompt = PAGE_EXTRACTION_PROMPT.replace('{{prdChunk}}', chunk);
        return await callAI_API(prompt, apiKey, apiUrl, model, temperature);
      },
      concurrency
    );
    allResults.push(...pageResults);
  }
  
  const endTime = Date.now();
  const processingTime = endTime - startTime;
  
  // 第四步：统计结果
  const successCount = allResults.filter(r => r.success).length;
  const failCount = allResults.filter(r => !r.success).length;
  const fieldCount = allResults.filter(r => r.success && r.data?.type === 'field').length;
  const buttonCount = allResults.filter(r => r.success && r.data?.type === 'button').length;
  const pageCount = allResults.filter(r => r.success && r.data?.type === 'page').length;
  
  // 更新统计信息
  document.getElementById('totalChunks').textContent = chunks.length;
  document.getElementById('validRequirements').textContent = successCount;
  document.getElementById('fieldCount').textContent = fieldCount;
  document.getElementById('buttonCount').textContent = buttonCount;
  document.getElementById('pageCount').textContent = pageCount;
  document.getElementById('processingTime').textContent = `${processingTime}ms`;
  document.getElementById('statsPanel').style.display = 'block';
  
  updateStatus(`解析完成！成功${successCount}条，失败${failCount}条，耗时${processingTime}ms`, 'success');
  
  // 返回结果
  return {
    chunks: chunks.length,
    results: allResults,
    stats: {
      success: successCount,
      failed: failCount,
      fields: fieldCount,
      buttons: buttonCount,
      pages: pageCount,
      time: processingTime
    }
  };
}

// ==================== 7. UI交互函数 ====================
function updateStatus(message, type) {
  const statusEl = document.getElementById('statusMessage');
  statusEl.textContent = message;
  statusEl.className = `status-message ${type}`;
}

function updateProgress(percent) {
  const progressBar = document.getElementById('progressBar');
  progressBar.style.width = `${percent}%`;
}

function displayResults(results) {
  const outputArea = document.getElementById('outputArea');
  const successfulResults = results.results.filter(r => r.success);
  
  if (successfulResults.length === 0) {
    outputArea.textContent = '// 没有解析出有效需求，请检查PRD文本或API配置';
    return;
  }
  
  const output = {
    summary: results.stats,
    requirements: successfulResults.map(r => r.data)
  };
  
  outputArea.textContent = JSON.stringify(output, null, 2);
}

// 开始解析
async function startParsing() {
  const prdText = document.getElementById('prdInput').value.trim();
  const apiKey = document.getElementById('apiKey').value.trim();
  const apiUrl = document.getElementById('apiUrl').value.trim();
  const model = document.getElementById('model').value;
  const temperature = parseFloat(document.getElementById('temperature').value);
  const concurrency = parseInt(document.getElementById('concurrency').value);
  
  // 验证输入
  if (!prdText) {
    updateStatus('请先输入PRD文本', 'error');
    return;
  }
  
  if (!apiKey) {
    updateStatus('请输入API Key', 'error');
    return;
  }
  
  // 禁用按钮，显示进度
  document.getElementById('parseBtn').disabled = true;
  updateProgress(0);
  updateStatus('开始解析...', 'info');
  
  try {
    const results = await parsePRD(prdText, {
      apiKey,
      apiUrl,
      model,
      temperature,
      concurrency
    });
    
    displayResults(results);
  } catch (error) {
    updateStatus(`解析失败: ${error.message}`, 'error');
    console.error(error);
  } finally {
    document.getElementById('parseBtn').disabled = false;
  }
}

// 加载示例
function loadExample() {
  const exampleText = `用户注册表单需求：

用户需要填写用户名，最多20个字符，必填
请输入邮箱地址，用于接收验证邮件，必须符合邮箱格式
用户需要设置密码，最少8个字符，最多20个字符，必填
请选择性别，单选框，选项包括男、女、保密
用户需要上传头像，支持jpg和png格式，文件大小不超过2MB

登录页面需求：

登录页面，路由为/login，包含用户名输入框、密码输入框、登录按钮
点击登录按钮后，先校验表单，校验通过则调用POST /api/login接口，成功后跳转到首页

个人中心页面需求：

个人中心页面，路由为/user/profile，包含头像展示、昵称修改、密码修改三个模块
用户可以点击保存按钮提交修改`;
  
  document.getElementById('prdInput').value = exampleText;
  updateStatus('已加载示例文本', 'success');
}

// 清空所有内容
function clearAll() {
  document.getElementById('prdInput').value = '';
  document.getElementById('outputArea').textContent = '// 解析结果将显示在这里...';
  document.getElementById('statusMessage').className = 'status-message';
  document.getElementById('statsPanel').style.display = 'none';
  updateProgress(0);
}

// 模型与API URL映射表
const MODEL_URL_MAP = {
  'qwen-turbo': 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  'qwen-plus': 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  'gpt-3.5-turbo': 'https://api.openai.com/v1/chat/completions'
};

// 温度滑块实时更新显示 + 模型切换自动更新API URL
document.addEventListener('DOMContentLoaded', () => {
  const tempSlider = document.getElementById('temperature');
  const tempValue = document.getElementById('tempValue');

  tempSlider.addEventListener('input', (e) => {
    tempValue.textContent = e.target.value;
  });

  // 切换模型时自动更新 API Base URL
  const modelSelect = document.getElementById('model');
  const apiUrlInput = document.getElementById('apiUrl');

  modelSelect.addEventListener('change', (e) => {
    const newUrl = MODEL_URL_MAP[e.target.value];
    if (newUrl) {
      apiUrlInput.value = newUrl;
    }
  });
});
