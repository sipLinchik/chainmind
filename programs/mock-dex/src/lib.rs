//! TEST ONLY. A scriptable "DEX" loaded at a whitelisted address inside the test VM, used to
//! emulate honest swaps and malicious routes. Never deployed to any cluster.
//! Data: sequence of ops
//!   0 from u8 | to u8 | amount u64                       system transfer
//!   1 src u8 | dst u8 | auth u8 | prog u8 | amount u64   SPL token transfer
//!   2 acct u8 | owner u8                                  system assign(acct -> key of account[owner])
//!   3 src u8 | delegate u8 | auth u8 | prog u8 | amount u64  SPL token approve
#![no_std]
extern crate alloc;
use alloc::vec::Vec;
use pinocchio::{
    cpi::invoke_with_slice,
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};

pinocchio::program_entrypoint!(process_instruction);
pinocchio::default_allocator!();
pinocchio::nostd_panic_handler!();

const SYSTEM: Address = Address::new_from_array([0u8; 32]);

fn call(program: &Address, accts: &[AccountView], idx: &[(usize, bool)], data: &[u8]) -> ProgramResult {
    let mut metas = Vec::new();
    let mut views = Vec::new();
    for &(i, w) in idx {
        let a = accts.get(i).ok_or(ProgramError::NotEnoughAccountKeys)?;
        metas.push(InstructionAccount::new(a.address(), w, a.is_signer()));
        views.push(*a);
    }
    invoke_with_slice(&InstructionView { program_id: program, accounts: &metas, data }, &views)
}

pub fn process_instruction(_pid: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let mut p = 0usize;
    let u64at = |o: usize| u64::from_le_bytes(data[o..o + 8].try_into().unwrap());
    while p < data.len() {
        match data[p] {
            0 => {
                let (f, t, amt) = (data[p + 1] as usize, data[p + 2] as usize, u64at(p + 3));
                let mut d = [0u8; 12];
                d[0] = 2;
                d[4..12].copy_from_slice(&amt.to_le_bytes());
                call(&SYSTEM, accounts, &[(f, true), (t, true)], &d)?;
                p += 11;
            }
            1 | 3 => {
                let (s, t, a, pr, amt) = (data[p + 1] as usize, data[p + 2] as usize, data[p + 3] as usize, data[p + 4] as usize, u64at(p + 5));
                let prog = *accounts[pr].address();
                let mut d = [0u8; 9];
                d[0] = if data[p] == 1 { 3 } else { 4 };
                d[1..9].copy_from_slice(&amt.to_le_bytes());
                let w2 = data[p] == 1;
                call(&prog, accounts, &[(s, true), (t, w2), (a, false)], &d)?;
                p += 13;
            }
            2 => {
                let (acct, owner) = (data[p + 1] as usize, data[p + 2] as usize);
                let mut d = [0u8; 36];
                d[0] = 1;
                d[4..36].copy_from_slice(accounts[owner].address().as_ref());
                call(&SYSTEM, accounts, &[(acct, true)], &d)?;
                p += 3;
            }
            _ => return Err(ProgramError::InvalidInstructionData),
        }
    }
    Ok(())
}
