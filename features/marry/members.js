/**
 * 群成员读取：兼容不同适配器
 *
 * 旧版直接用 icqq 的 e.group.getMemberMap()，还按 member.level == 1 过滤候选，
 * 换适配器就取不到人。这里依次尝试 getMemberMap / getMemberList，
 * 统一归一成 [{ uin, name }]，并按 uin 去重。
 */

/** 成员对象的展示名：群名片 > 昵称 > 其它名字字段 */
export function nameOf(member, fallback = '') {
  return member?.card || member?.nickname || member?.name || String(fallback)
}

/**
 * 取群成员列表
 * @returns {Promise<Array<{uin:string,name:string}>>} 拿不到接口时返回空数组；接口抛错则向上抛
 */
export async function listMembers(e) {
  const group = e?.group
  if (!group) return []

  let raw
  if (typeof group.getMemberMap === 'function') raw = await group.getMemberMap()
  else if (typeof group.getMemberList === 'function') raw = await group.getMemberList()
  else return []

  const values = raw instanceof Map ? [...raw.values()] : Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  for (const member of values) {
    const uin = String(member?.user_id ?? member?.uin ?? '')
    if (!uin || seen.has(uin)) continue
    seen.add(uin)
    out.push({ uin, name: nameOf(member, uin) })
  }
  return out
}

/**
 * 单个成员的展示名：先问适配器（便宜），拿不到再查成员列表
 * @returns {Promise<string>} 都没有时返回 QQ 号本身
 */
export async function memberName(e, uin) {
  const id = String(uin)
  try {
    const member = await e?.group?.pickMember?.(id)
    const name = nameOf(member, '')
    if (name) return name
  } catch {
    /* 退到成员列表 */
  }
  try {
    const list = await listMembers(e)
    return list.find(item => item.uin === id)?.name || id
  } catch {
    return id
  }
}
