"use strict";

function validateDesdobros(value) {
  if (!Array.isArray(value) || !value.length ||
      value.some((entry) => !Number.isSafeInteger(entry) || entry <= 0) ||
      new Set(value).size !== value.length) {
    throw new Error("Informe um ou mais desdobros inteiros positivos, seguros e distintos.");
  }
  return [...value];
}

function documentCode(type, number, date) {
  if (!number || !type) return "";
  if (!["AF", "OS"].includes(type) || typeof number !== "string" || !/^\d{1,80}$/.test(number)) {
    throw new Error("O número da AF ou OS deve conter apenas dígitos.");
  }
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
    throw new Error("A data do pedido é inválida. Corrija-a antes de alterar o status.");
  }
  return `${type}${number.replace(/^0+(?=\d)/, "")}.${date.slice(0, 4)}`;
}

function recalculateOrder(items) {
  const round = (value) => Number(value.toFixed(2));
  const updated = items.map((item) => {
    const canceled = item.quantidade_cancelada === undefined ? 0 : item.quantidade_cancelada;
    const returned = item.quantidade_devolvida === undefined ? 0 : item.quantidade_devolvida;
    if (![item.quantidade, item.quantidade_entregue, item.valor_unitario, canceled, returned].every((value) =>
      typeof value === "number" && Number.isFinite(value)) || item.quantidade <= 0 ||
      item.quantidade_entregue < 0 || canceled < 0 || returned < 0 || returned > canceled ||
      item.quantidade_entregue + canceled > item.quantidade + 1e-9 || item.valor_unitario < 0) {
      throw new Error("Os itens do pedido precisam ser regularizados.");
    }
    const valor_total = round((item.quantidade - canceled) * item.valor_unitario);
    const valor_entregue = round(item.quantidade_entregue * item.valor_unitario);
    return { ...item, valor_total, valor_entregue, valor_aberto: round(valor_total - valor_entregue) };
  });
  const total = round(updated.reduce((sum, item) => sum + item.valor_total, 0));
  const valor_entregue = round(updated.reduce((sum, item) => sum + item.valor_entregue, 0));
  if (!Number.isSafeInteger(Math.round(total * 100))) throw new Error("O valor total do pedido é muito alto.");
  return { itens: updated, total, valor_entregue, valor_aberto: round(total - valor_entregue) };
}

function finalizeOrder(items) {
  const deliveredItems = items.map((item) => ({
    ...item,
    quantidade_entregue: item.quantidade - (item.quantidade_cancelada || 0)
  }));
  return recalculateOrder(deliveredItems);
}

function validateOrder(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Pedido inválido.");
  const desdobros = validateDesdobros(input.desdobros);
  const text = (value, max, required = true) => {
    if (typeof value !== "string" || value.trim().length > max || (required && !value.trim())) {
      throw new Error("Verifique os campos do pedido.");
    }
    return value.trim();
  };
  const date = (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      Number.isNaN(Date.parse(`${value}T00:00:00Z`)) ||
      new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
      throw new Error("Informe datas válidas.");
    }
    return value;
  };
  const uuid = (value, required = true) => {
    if (required && typeof value !== "string") throw new Error("Selecione um local de entrega.");
    if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
      return "";
    }
    return value;
  };
  const codigo = text(input.codigo_fornecedor, 16);
  if (!/^[0-9a-f]{16}$/.test(codigo)) throw new Error("Código de fornecedor inválido.");
  const cnpjCpf = typeof input.cnpj_fornecedor === "string" ? input.cnpj_fornecedor.trim() : "";
  if (cnpjCpf && !/^(?:[0-9]{11,14}|[A-Z0-9]{14})$/.test(cnpjCpf)) throw new Error("CNPJ ou CPF do fornecedor inválido.");
  if (!Array.isArray(input.itens) || !input.itens.length || input.itens.length > 500) {
    throw new Error("Informe entre 1 e 500 itens.");
  }
  const round = (value) => Number(value.toFixed(2));
  const itens = input.itens.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error("Item inválido.");
    const { quantidade, quantidade_entregue, valor_unitario } = item;
    if (!Number.isSafeInteger(quantidade) || !Number.isSafeInteger(quantidade_entregue) ||
      typeof valor_unitario !== "number" || !Number.isFinite(valor_unitario) ||
      quantidade <= 0 || quantidade > 1e9 || quantidade_entregue < 0 || quantidade_entregue > quantidade ||
      valor_unitario < 0 || valor_unitario > 1e9) {
      throw new Error("Informe quantidades inteiras válidas e verifique os valores dos itens.");
    }
    const valor_total = round(quantidade * valor_unitario);
    const valor_entregue = round(quantidade_entregue * valor_unitario);
    return {
      codigo: index + 1, descricao: text(item.descricao, 200), quantidade, quantidade_entregue,
      valor_unitario, valor_total, valor_entregue, valor_aberto: round(valor_total - valor_entregue)
    };
  });
  const total = round(itens.reduce((sum, item) => sum + item.valor_total, 0));
  const valor_entregue = round(itens.reduce((sum, item) => sum + item.valor_entregue, 0));
  if (!Number.isSafeInteger(Math.round(total * 100))) throw new Error("O valor total do pedido é muito alto.");
  const novos = input.novos_comentarios;
  if (!Array.isArray(novos) || novos.length > 100) throw new Error("Comentários inválidos.");
  const tipoDocumento = input.tipo_documento === undefined ? "" : input.tipo_documento;
  if (!["", "AF", "OS"].includes(tipoDocumento)) throw new Error("Selecione AF ou OS.");
  const numeroDocumento = text(input.AF, 80, false);
  if (numeroDocumento && !/^\d+$/.test(numeroDocumento)) throw new Error("O número da AF ou OS deve conter apenas dígitos.");
  const deliveryLocationId = uuid(input.deliveryLocationId, true);
  const pickupRequired = input.pickupRequired === undefined ? false : input.pickupRequired;
  if (typeof pickupRequired !== "boolean") throw new Error("Informe se o pedido necessita de coleta.");
  let pickupLocation = null;
  if (pickupRequired) {
    const raw = input.pickupLocation;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Informe o local de coleta.");
    const name = text(raw.name, 120);
    const cep = text(raw.cep, 9).replace(/\D/g, "");
    const number = text(raw.number, 12);
    const address = text(raw.address, 240);
    const complement = text(raw.complement ?? "", 120, false);
    if (!/^\d{8}$/.test(cep) || !/^\d{1,12}$/.test(number)) {
      throw new Error("Informe um CEP válido e o número do local de coleta.");
    }
    pickupLocation = {
      name, cep: `${cep.slice(0, 5)}-${cep.slice(5)}`, number, address, complement
    };
  }
  return {
    fields: {
      data: date(input.data), data_entrega: date(input.data_entrega), descricao: text(input.descricao, 180),
      fornecedor: text(input.fornecedor, 180), codigo_fornecedor: codigo, cnpj_fornecedor: cnpjCpf, AF: numeroDocumento, tipo_documento: tipoDocumento,
      deliveryLocationId, pickupRequired, pickupLocation, desdobros, itens, total, valor_entregue, valor_aberto: round(total - valor_entregue)
    },
    comments: novos.map((comment) => text(comment, 2000))
  };
}

module.exports = { validateOrder, validateDesdobros, documentCode, recalculateOrder, finalizeOrder };
